/* MES Thermaclim – saisie des fiches de mise en service et édition des rapports PDF.
   Tout fonctionne hors ligne : données et photos dans IndexedDB, modèles PDF en cache. */
'use strict';
const VERSION = '1.10.1';
const DEFAULT_CHANTIERS = [
  'T26-CH0205_REPOSOIR 10 - 14B', "T26-CH0197_CLIM O'HANA", 'T26-CH0101_ARBORA B11', 'T26-CH0184_ASTERS 22',
  'T26-CH0123_SAPAY', 'T26-CH0122_MONNIAZ 121 - Jussy', 'T25-CH1209 BLANCHERIE 14-24', 'T26-CH0086_PREFAULLY 25',
  'T26-CH0104_ROVERAY 14', 'T25-CH1157_GRANGE LEVRIER 14-19 - VENT', 'T25-CH1164_Chemin de blonay 1, Veyrier', 'T25-CH1147_PRE-MONNARD'
];

/* ---------- stockage ---------- */
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('mes-thermaclim', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => {
    const t = db.transaction('kv', mode); const s = t.objectStore('kv'); const q = fn(s);
    t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); }); };
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)), del: k => tx('readwrite', s => s.delete(k)) };
})();

const S = { fiches: [], settings: null, chantiers: [], rapports: [], view: { name: 'home' } };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const today = () => { const d = new Date(); return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`; };
const saveAll = () => Promise.all([DB.set('settings', S.settings), DB.set('chantiers', S.chantiers), DB.set('rapports', S.rapports)]);
let saveTimer; const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveAll, 400); };

function parseChantier(s) {
  const m = s.trim().match(/^(T\d{2}-CH\d+)[_\s-]*(.*)$/i);
  return { id: uid(), code: m ? m[1] : '', nom: m ? m[2].trim() : s.trim(), adresse: '' };
}

/* ---------- petits utilitaires DOM ---------- */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}
function toast(msg, ms = 2200) { const t = el('div', { class: 'toast' }, msg); document.body.append(t); setTimeout(() => t.remove(), ms); }
function go(view) { S.view = view; render(); window.scrollTo(0, 0); }
const chantierLabel = c => [c.code, c.nom].filter(Boolean).join(' ');
const fiche = id => S.fiches.find(f => f.id === id);

/* ---------- pré-remplissage ---------- */
function prefillValue(key, ch, fi) {
  const lieu = S.settings.lieu || 'Genève';
  switch (key) {
    case 'affaire': return ch.nom || '';
    case 'numero': return ch.code || '';
    case 'adresse': return ch.adresse || '';
    case 'designation': return fi.designation || '';
    case 'nom': return S.settings.nom || '';
    case 'date': return today();
    case 'lieudate': return `${lieu}, ${today()}`;
  }
  return '';
}
function newRapport(ch, fi) {
  const r = { id: uid(), chantierId: ch.id, ficheId: fi.id, titre: '', values: {}, photos: {}, rows: {}, sig: S.settings.signature ? 'saved' : null, created: Date.now(), updated: Date.now() };
  for (const it of fi.items) if (it.prefill) r.values[it.f] = prefillValue(it.prefill, ch, fi);
  fi.items.forEach((it, i) => { if (it.k === 'table' && !it.rowLabels) r.rows[i] = 1; });
  return r;
}

/* ---------- plusieurs équipements sur une même fiche (groupe) ---------- */
const MULTI = ['circulateurs', 'vase', 'echangeurs', 'filtre', 'solaire', 'ventil-debit', 'ventil-bouche', 'ventil-reglage'];
const groupOf = r => r.group ? S.rapports.filter(x => x.group === r.group).sort((a, b) => (a.gi || 0) - (b.gi || 0) || a.created - b.created) : [r];
function equipLabel(r, i) {
  const fi = fiche(r.ficheId); const it = fi.items.find(x => x.k === 'text' && !x.prefill && /^N°/.test(x.label));
  return (it && r.values[it.f]) || r.titre || `${fi.designation || 'Équipement'} ${i + 1}`;
}
function addToGroup(r) {
  const fi = fiche(r.ficheId), c = S.chantiers.find(x => x.id === r.chantierId);
  if (!r.group) { r.group = uid(); r.gi = 0; }
  const g = groupOf(r); const n = newRapport(c, fi);
  for (const it of fi.items) if (it.prefill && r.values[it.f]) n.values[it.f] = r.values[it.f];
  n.group = r.group; n.gi = Math.max(...g.map(x => x.gi || 0)) + 1;
  S.rapports.push(n); saveAll(); go({ name: 'rapport', id: n.id });
}
/* un PDF par groupe : les fiches des équipements les unes après les autres */
async function buildGroupPdf(rs) {
  if (rs.length === 1) return buildPdf(rs[0]);
  const out = await PDFLib.PDFDocument.create();
  for (const r of rs) { const src = await PDFLib.PDFDocument.load(await buildPdf(r)); (await out.copyPages(src, src.getPageIndices())).forEach(p => out.addPage(p)); }
  const fi = fiche(rs[0].ficheId), c = S.chantiers.find(x => x.id === rs[0].chantierId);
  out.setTitle(`${fi.title} – ${chantierLabel(c)}`); out.setCreator('MES Thermaclim');
  return out.save();
}
const groupName = rs => { if (rs.length === 1) return fileName(rs[0]); const fi = fiche(rs[0].ficheId); const c = S.chantiers.find(x => x.id === rs[0].chantierId);
  return `${c.code || c.nom} - MES ${fi.title} (${rs.map((r, i) => equipLabel(r, i)).join(', ')}) - ${today()}.pdf`.replace(/[\\/:*?"<>|]/g, '-').slice(0, 180).replace(/(\.pdf)?$/, '.pdf'); };

/* ---------- écrans ---------- */
function header(title, left, right) {
  return el('header', {}, left || null, el('h1', {}, title), right || null);
}
function render() {
  const app = document.getElementById('app'); app.innerHTML = '';
  if (!navigator.onLine) app.append(el('div', { class: 'off' }, 'Hors ligne – tout est enregistré sur le téléphone'));
  const v = S.view;
  ({ home: viewHome, chantier: viewChantier, rapport: viewRapport, settings: viewSettings, newfiche: viewNewFiche }[v.name] || viewHome)(app);
}

function viewHome(app) {
  app.append(el('header', { class: 'home' }, el('img', { src: 'icons/logo.png', alt: 'Thermaclim Energies', class: 'logo' }), el('h1', {}, 'Mise en service'), el('button', { onclick: () => go({ name: 'settings' }) }, 'Réglages')));
  const m = el('main', { class: 'list' });
  if (!S.settings.nom) m.append(el('div', { class: 'card', onclick: () => go({ name: 'settings' }) }, el('div', { class: 't' }, el('b', {}, 'Première utilisation'), el('span', { class: 'mu' }, 'Indique ton nom et enregistre ta signature dans les Réglages.'))));
  m.append(el('h2', {}, 'Chantiers'));
  for (const c of S.chantiers) {
    const n = S.rapports.filter(r => r.chantierId === c.id).length;
    m.append(el('div', { class: 'card', onclick: () => go({ name: 'chantier', id: c.id }) },
      el('div', { class: 't' }, el('b', {}, c.nom || c.code), el('span', { class: 'mu' }, c.code + (c.adresse ? ' · ' + c.adresse : ''))),
      el('span', { class: 'badge' }, n ? `${n} fiche${n > 1 ? 's' : ''}` : '—')));
  }
  m.append(el('button', { class: 'btn sec wide', onclick: () => { const s = prompt('Nouveau chantier (ex. T26-CH0300_NOM DU CHANTIER)'); if (s) { S.chantiers.push(parseChantier(s)); saveAll(); render(); } } }, '+ Ajouter un chantier'));
  app.append(m);
}

function viewChantier(app) {
  const c = S.chantiers.find(x => x.id === S.view.id); if (!c) return go({ name: 'home' });
  const sel = S.view.sel || (S.view.sel = new Set());
  app.append(header(c.nom || c.code, el('button', { onclick: () => go({ name: 'home' }) }, '‹')));
  const m = el('main');
  const info = el('div', { class: 'card' },
    el('label', { class: 'f' }, el('span', {}, 'N° de dossier'), el('input', { value: c.code, oninput: e => { c.code = e.target.value; saveSoon(); } })),
    el('label', { class: 'f' }, el('span', {}, 'Affaire'), el('input', { value: c.nom, oninput: e => { c.nom = e.target.value; saveSoon(); } })),
    el('label', { class: 'f' }, el('span', {}, 'Adresse / situation'), el('input', { value: c.adresse, placeholder: 'Adresse du chantier', oninput: e => { c.adresse = e.target.value; saveSoon(); } })));
  m.append(info);
  const tab = S.view.tab || 'fiches';
  const nd = (c.docs || []).filter(d => (d.tab || 'plans') === 'plans').length, nf = (c.docs || []).filter(d => d.tab === 'ft').length;
  m.append(el('div', { class: 'tabs' },
    el('button', { class: tab === 'fiches' ? 'on' : '', onclick: () => { S.view.tab = 'fiches'; render(); } }, 'Fiches'),
    el('button', { class: tab === 'plans' ? 'on' : '', onclick: () => { S.view.tab = 'plans'; render(); } }, `Plans${nd ? ' (' + nd + ')' : ''}`),
    el('button', { class: tab === 'ft' ? 'on' : '', onclick: () => { S.view.tab = 'ft'; render(); } }, `Dossier tech.${nf ? ' (' + nf + ')' : ''}`)));
  const rs = S.rapports.filter(r => r.chantierId === c.id).sort((a, b) => b.updated - a.updated);
  if (tab === 'plans' || tab === 'ft') { m.append(docsView(c, tab)); app.append(m); return; }
  if (!rs.length) m.append(el('div', { class: 'empty' }, 'Aucune fiche pour ce chantier. Ajoute la première avec le bouton ci-dessous.'));
  const seen = new Set();
  for (const r of rs) {
    if (r.group) { if (seen.has(r.group)) continue; seen.add(r.group); }
    const g = groupOf(r).filter(x => x.chantierId === c.id);
    const fi = fiche(r.ficheId); const np = g.reduce((s, x) => s + Object.values(x.photos).reduce((a, b) => a + b.length, 0), 0);
    const cb = el('input', { type: 'checkbox', class: 'chk', onclick: e => e.stopPropagation(), onchange: e => { e.target.checked ? sel.add(r.id) : sel.delete(r.id); updBar(); } });
    cb.checked = sel.has(r.id);
    m.append(el('div', { class: 'card row', style: 'cursor:pointer', onclick: () => go({ name: 'rapport', id: g[0].id }) }, cb,
      el('div', { class: 't', style: 'flex:1;min-width:0' }, el('b', {}, fi.title, g.length > 1 ? el('span', { class: 'badge', style: 'margin-left:6px' }, g.length + ' équipements') : null, r.prepRef ? el('span', { class: 'badge', style: 'margin-left:6px' }, 'bureau') : null), el('span', { class: 'mu' }, [g.length > 1 ? g.map(equipLabel).join(', ') : (r.titre || r.values[fi.items.find(i => i.prefill === 'designation')?.f] || ''), new Date(r.updated).toLocaleDateString('fr-CH'), np ? np + ' photo' + (np > 1 ? 's' : '') : ''].filter(Boolean).join(' · ')))));
  }
  m.append(el('button', { class: 'btn wide', onclick: () => go({ name: 'newfiche', id: c.id }) }, '+ Nouvelle fiche'));
  if (S.view.sel.size === 0 && rs.length) m.append(el('p', { class: 'mu', style: 'text-align:center' }, IS_PC ? 'Coche plusieurs fiches pour les enregistrer d’un coup.' : 'Coche plusieurs fiches pour les envoyer dans un seul mail.'));
  if (IS_PC && window.showDirectoryPicker) m.append(el('p', { class: 'mu', style: 'text-align:center' }, S.settings.noFolder ? 'PDF téléchargés (Edge : réglage « Demander où enregistrer ») · ' : c.dirName ? `PDF enregistrés dans le dossier « ${c.dirName} » · ` : 'Les PDF seront enregistrés dans le dossier que tu choisiras · ',
    el('a', { href: '#', onclick: async e => { e.preventDefault(); try { await chantierDir(c, true); S.settings.noFolder = false; saveSoon(); render(); } catch (x) {} } }, c.dirName ? 'changer' : 'choisir maintenant')));
  m.append(el('div', { style: 'height:20px' }), el('button', { class: 'btn del wide', onclick: () => { if (confirm('Supprimer ce chantier et toutes ses fiches ?')) { rs.forEach(delRapportPhotos); S.rapports = S.rapports.filter(r => r.chantierId !== c.id); S.chantiers = S.chantiers.filter(x => x !== c); saveAll(); go({ name: 'home' }); } } }, 'Supprimer le chantier'));
  app.append(m);
  const bar = el('div', { class: 'bar' }); app.append(bar);
  function updBar() {
    bar.innerHTML = ''; const n = sel.size;
    bar.style.display = n ? 'flex' : 'none';
    const pick = () => rs.filter(r => sel.has(r.id)).flatMap(r => r.group ? groupOf(r) : [r]);
    if (IS_PC) bar.append(el('button', { class: 'btn sec', onclick: () => sendRapports(pick(), c, 'mail') }, 'Envoyer par mail'));
    bar.append(el('button', { class: 'btn', onclick: () => sendRapports(pick(), c) }, IS_PC ? `Enregistrer ${n} PDF` : `Envoyer ${n} fiche${n > 1 ? 's' : ''} par mail`));
  }
  updBar();
}

function viewNewFiche(app) {
  const c = S.chantiers.find(x => x.id === S.view.id);
  app.append(header('Nouvelle fiche', el('button', { onclick: () => go({ name: 'chantier', id: c.id }) }, '‹')));
  const m = el('main', { class: 'list' });
  const groups = [['Hydraulique', ['mise-en-eau-pression', 'mise-en-eau-rincage', 'circulateurs', 'vase', 'vanne-equilibrage', 'equilibrage-collecteurs', 'filtre', 'echangeurs', 'solaire', 'protocole-chape']],
    ['Ventilation', ['ventil-debit', 'ventil-bouche', 'ventil-reglage', 'turbinettes']], ['Attestations', ['attest-isolation', 'attest-ventilation', 'attest-chauffage', 'attest-etancheite', 'attest-cheminee']], ['Chauffage', ['air-chaudiere']]];
  for (const [g, ids] of groups) {
    m.append(el('h2', {}, g));
    for (const id of ids) { const fi = fiche(id); if (!fi) continue;
      m.append(el('div', { class: 'card', onclick: () => { const r = newRapport(c, fi); S.rapports.push(r); saveAll(); go({ name: 'rapport', id: r.id }); } }, el('div', { class: 't' }, el('b', {}, fi.title)), el('span', { class: 'badge' }, '+'))); }
  }
  app.append(m);
}

/* ---------- édition d'une fiche ---------- */
function viewRapport(app) {
  const r = S.rapports.find(x => x.id === S.view.id); if (!r) return go({ name: 'home' });
  const fi = fiche(r.ficheId); const c = S.chantiers.find(x => x.id === r.chantierId);
  const touch = () => { r.updated = Date.now(); saveSoon(); };
  app.append(header(fi.title, el('button', { onclick: () => { saveAll(); go({ name: 'chantier', id: c.id }); } }, '‹')));
  const m = el('main');
  m.append(el('div', { class: 'mu', style: 'margin:0 4px 10px' }, chantierLabel(c)));
  if (r.bureau && Object.keys(r.bureau).length) m.append(el('div', { class: 'card burnote' }, el('b', {}, 'Fiche préparée par le bureau'), el('div', { class: 'mu' }, 'Les cases en jaune contiennent les valeurs théoriques à respecter. Complète les valeurs réelles mesurées.')));
  if (MULTI.includes(fi.id)) {
    const g = groupOf(r); const tabs = el('div', { class: 'chips', style: 'margin-bottom:12px' });
    if (g.length > 1) g.forEach((x, i) => tabs.append(el('button', { class: 'chip' + (x === r ? ' on' : ''), onclick: () => { saveAll(); go({ name: 'rapport', id: x.id }); } }, equipLabel(x, i))));
    tabs.append(el('button', { class: 'chip', style: 'border-style:dashed', onclick: () => { saveAll(); addToGroup(r); } }, '+ Ajouter un ' + (fi.designation || 'équipement').toLowerCase()));
    m.append(el('div', { class: 'mu', style: 'margin:0 4px 6px' }, g.length > 1 ? `${g.length} équipements sur cette fiche, un PDF commun` : 'Plusieurs équipements ? Ajoute-les ici, ils sortent dans le même PDF.'), tabs);
  }
  m.append(el('label', { class: 'f' }, el('span', {}, 'Nom de la fiche dans la liste (facultatif)'), el('input', { value: r.titre, placeholder: 'ex. Circulateur chauffage CH1', oninput: e => { r.titre = e.target.value; touch(); } })));

  const input = (it) => {
    const bur = r.bureau && it.f in r.bureau;
    const attrs = { value: r.values[it.f] || '', class: bur ? 'bur' : null, oninput: e => { r.values[it.f] = e.target.value; touch(); } };
    const inp = it.multi ? el('textarea', attrs) : el('input', Object.assign(attrs, { inputmode: /\((bar|kW|W|V|A|Hz|Pa|%|l\/h|m3\/h|m³\/h|mCE|kPa|Kpa|min|s)\)|°C|Nombre|DN|Débit|Pression|Puissance|Tension|Intensité|Volume|Qté/i.test(it.label) && !/Type|Marque|Vérification/.test(it.label) ? 'decimal' : null }));
    return inp;
  };
  let card = null; const flush = () => { if (card) { m.append(card); card = null; } };
  const ensure = () => card || (card = el('div', { class: 'card' }));
  fi.items.forEach((it, idx) => {
    if (it.k === 'section') { flush(); m.append(el('h2', {}, it.label)); return; }
    if (it.k === 'text') {
      const box = el('label', { class: 'f' }, el('span', {}, it.label), input(it));
      if (it.photo) box.append(photoBlock(r, 'f:' + it.f, touch));
      ensure().append(box); return;
    }
    if (it.k === 'check') {
      const cb = el('input', { type: 'checkbox', class: 'chk', onchange: e => { r.values[it.f] = e.target.checked; touch(); } }); cb.checked = !!r.values[it.f];
      ensure().append(el('label', { class: 'row f' }, cb, el('span', {}, it.label))); return;
    }
    if (it.k === 'choice') {
      const chips = el('div', { class: 'chips' });
      const draw = () => { chips.innerHTML = ''; for (const o of it.options) chips.append(el('button', { class: 'chip' + (r.values[o.f] ? ' on' : '') + (r.bureau && r.bureau[o.f] ? ' bur' : ''), onclick: () => { const was = r.values[o.f]; it.options.forEach(x => r.values[x.f] = false); r.values[o.f] = !was; touch(); draw(); } }, o.label)); };
      draw(); ensure().append(el('div', { class: 'f' }, el('span', { class: 'mu' }, it.label), chips)); return;
    }
    if (it.k === 'sign') { flush(); m.append(signBlock(r, it, touch)); return; }
    if (it.k === 'table') {
      flush();
      const fixed = !!it.rowLabels; const max = it.cells.length;
      const n = fixed ? max : Math.min(max, r.rows[idx] || 1);
      m.append(el('h2', {}, fixed ? 'Mesures' : `Mesures (${n}/${max} lignes)`));
      for (let j = 0; j < n; j++) {
        const cells = it.cells[j];
        const title = fixed ? it.rowLabels[j] : `${it.rowName || 'Ligne'} ${j + 1}`;
        const rc = el('div', { class: 'card mrow' }, el('div', { class: 'hd' }, el('b', {}, title)));
        const g = el('div', { class: it.cols.length === 2 ? 'grid2' : '' });
        cells.forEach((f, k) => (it.numCol && k === 0) || g.append(el('label', { class: 'f' }, el('span', {}, it.cols[k] || `Col. ${k + 1}`), input({ f, label: (it.cols[k] || '') + ' ' + (fixed ? it.rowLabels[j] : '') }))));
        rc.append(g, photoBlock(r, `t${idx}:r${j}`, touch));
        m.append(rc);
      }
      if (!fixed && n < max) m.append(el('button', { class: 'btn sec wide', style: 'margin-bottom:10px', onclick: () => { r.rows[idx] = n + 1; touch(); render(); } }, it.rowName ? '+ Ajouter une ' + it.rowName.toLowerCase() : '+ Ajouter une ligne'));
      if (!fixed && n > 1) m.append(el('button', { class: 'btn sm del', style: 'margin-bottom:14px', onclick: () => { const last = it.cells[n - 1]; if (last.some(f => r.values[f]) && !confirm('Effacer la dernière ligne ?')) return; last.forEach(f => delete r.values[f]); r.rows[idx] = n - 1; touch(); render(); } }, 'Retirer la dernière ligne'));
    }
  });
  flush();
  m.append(ftBlock(r, touch));
  m.append(el('div', { style: 'height:16px' }),
    el('div', { class: 'row' },
      el('button', { class: 'btn sec', onclick: () => { const r2 = JSON.parse(JSON.stringify(r)); r2.id = uid(); r2.photos = {}; r2.titre = (r.titre || fi.title) + ' (copie)'; r2.created = r2.updated = Date.now(); delete r2.group; delete r2.gi; S.rapports.push(r2); saveAll(); go({ name: 'rapport', id: r2.id }); toast('Fiche dupliquée (sans les photos)'); } }, 'Dupliquer'),
      el('button', { class: 'btn del', onclick: () => { if (confirm('Supprimer cette fiche ?')) { delRapportPhotos(r); if (r.prepRef) (S.settings.prepIgnored = S.settings.prepIgnored || []).push(r.prepRef); const rest = groupOf(r).filter(x => x !== r); S.rapports = S.rapports.filter(x => x !== r); if (rest.length === 1) { delete rest[0].group; delete rest[0].gi; } saveAll(); go(rest.length ? { name: 'rapport', id: rest[0].id } : { name: 'chantier', id: c.id }); } } }, groupOf(r).length > 1 ? 'Supprimer cet équipement' : 'Supprimer')));
  app.append(m);
  if (S.token) m.append(el('div', { class: 'card burnote', style: 'margin-top:14px' },
    el('b', {}, 'Mode bureau'),
    el('div', { class: 'mu', style: 'margin:4px 0 10px' }, r.pcRef ? `Publiée vers les téléphones${r.pcPub ? ' le ' + new Date(r.pcPub).toLocaleString('fr-CH') : ''}. Republie après chaque modification.` : 'Envoie cette fiche sur les téléphones : les valeurs saisies y apparaîtront en jaune.'),
    el('div', { class: 'row' },
      el('button', { class: 'btn sm', onclick: () => publishToPhones(r) }, r.pcRef ? 'Republier' : 'Publier vers les téléphones'),
      r.pcRef ? el('button', { class: 'btn sm del', onclick: () => unpublishFromPhones(r) }, 'Retirer des téléphones') : null)));
  app.append(el('div', { class: 'bar' },
    el('button', { class: 'btn sec', onclick: () => previewPdf(r) }, 'Aperçu PDF'),
    IS_PC ? el('button', { class: 'btn sec', onclick: () => sendRapports(groupOf(r), c, 'mail') }, 'Envoyer par mail') : null,
    el('button', { class: 'btn', onclick: () => sendRapports(groupOf(r), c) }, IS_PC ? 'Enregistrer le PDF' : 'Envoyer par mail')));
}

/* ---------- photos ---------- */
const photoCache = new Map();
async function photoURL(id) {
  if (photoCache.has(id)) return photoCache.get(id);
  const b = await DB.get('p:' + id); if (!b) return '';
  const u = URL.createObjectURL(b); photoCache.set(id, u); return u;
}
function photoBlock(r, key, touch) {
  const wrap = el('div', {});
  const list = el('div', { class: 'photos' });
  const file = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none', onchange: async e => {
    for (const f of e.target.files) {
      try { const blob = await shrink(f); const id = uid(); await DB.set('p:' + id, blob); (r.photos[key] = r.photos[key] || []).push(id); }
      catch (err) { toast('Photo illisible : ' + err.message); }
    }
    e.target.value = ''; touch(); await saveAll(); draw();
  } });
  async function draw() {
    list.innerHTML = '';
    for (const id of r.photos[key] || []) {
      const img = el('img', { alt: 'photo' }); photoURL(id).then(u => img.src = u);
      list.append(el('div', { class: 'ph' }, img, el('button', { 'aria-label': 'Supprimer la photo', onclick: async ev => { ev.preventDefault(); if (!confirm('Supprimer cette photo ?')) return; r.photos[key] = r.photos[key].filter(x => x !== id); if (!r.photos[key].length) delete r.photos[key]; await DB.del('p:' + id); touch(); draw(); } }, '×')));
    }
  }
  draw();
  wrap.append(el('div', { class: 'row', style: 'justify-content:flex-start' }, el('button', { class: 'camb', style: 'flex:0 0 auto', onclick: e => { e.preventDefault(); file.click(); } }, '📷 Photo')), list, file);
  return wrap;
}
function delRapportPhotos(r) {
  for (const ids of Object.values(r.photos || {})) for (const id of ids) DB.del('p:' + id);
  for (const ft of r.fts || []) if (!ft.docRef && !S.rapports.some(x => x !== r && (x.fts || []).some(y => y.id === ft.id))) DB.del('ft:' + ft.id);
}

/* ---------- fiches techniques (PDF) jointes à la fin du rapport ---------- */
function pickFromDossier(c, r, done) {
  const docs = (c.docs || []).filter(d => d.tab === 'ft' && d.ext === 'pdf');
  const chosen = new Set((r.fts || []).filter(f => f.docRef).map(f => f.docRef));
  const q = el('input', { placeholder: 'Rechercher (ex. vanne, Grundfos…)', style: 'margin-bottom:10px' });
  const list = el('div', {});
  const draw = () => { list.innerHTML = ''; const t = norm(q.value);
    const cats = [...new Set(docs.map(d => d.cat))];
    for (const cat of cats) { const ds = docs.filter(d => d.cat === cat && (!t || norm(d.name + ' ' + cat).includes(t))); if (!ds.length) continue;
      list.append(el('div', { class: 'mu', style: 'margin:10px 0 4px;font-weight:600' }, cat));
      for (const d of ds) { const cb = el('input', { type: 'checkbox', class: 'chk', onchange: e => e.target.checked ? chosen.add(d.id) : chosen.delete(d.id) }); cb.checked = chosen.has(d.id);
        list.append(el('label', { class: 'row', style: 'margin-bottom:6px;justify-content:flex-start' }, cb, el('span', { style: 'flex:1' }, d.name))); } } };
  q.addEventListener('input', draw); draw();
  const modal = el('div', { class: 'modal' }, el('div', { class: 'sheet' }, el('b', {}, 'Dossier technique – ' + (c.nom || c.code)), el('div', { style: 'height:8px' }), q, list,
    el('div', { class: 'row', style: 'margin-top:12px;position:sticky;bottom:0;background:var(--card);padding-top:8px' },
      el('button', { class: 'btn sec', onclick: () => modal.remove() }, 'Annuler'),
      el('button', { class: 'btn', onclick: () => {
        r.fts = (r.fts || []).filter(f => !f.docRef || chosen.has(f.docRef));
        for (const id of chosen) if (!r.fts.some(f => f.docRef === id)) { const d = docs.find(x => x.id === id); r.fts.push({ id: uid(), docRef: id, name: d.name, path: d.path }); }
        modal.remove(); done(); } }, 'Valider'))));
  document.body.append(modal);
}
const ftKey = ft => ft.docRef ? 'doc:' + ft.docRef : 'ft:' + ft.id;
function ftBlock(r, touch) {
  const card = el('div', { class: 'card' }, el('b', {}, 'Fiches techniques du matériel'),
    el('div', { class: 'mu', style: 'margin:2px 0 8px' }, 'Les PDF joints sont ajoutés à la fin du rapport.'));
  const list = el('div', {}); card.append(list);
  const draw = () => {
    list.innerHTML = '';
    if (!(r.fts || []).length) list.append(el('div', { class: 'mu', style: 'margin-bottom:8px' }, 'Aucune FT jointe.'));
    for (const ft of r.fts || []) list.append(el('div', { class: 'row', style: 'margin-bottom:6px' },
      el('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, '📄 ' + ft.name),
      el('button', { class: 'btn sm sec', style: 'flex:0 0 auto', onclick: async () => { const b = ft.docRef ? await getDocBlob(ft.docRef) : await DB.get(ftKey(ft)); if (!b) return toast('FT pas encore téléchargée'); window.open(URL.createObjectURL(b), '_blank'); } }, 'Voir'),
      el('button', { class: 'btn sm del', style: 'flex:0 0 auto', onclick: () => { if (!confirm('Retirer « ' + ft.name + ' » ?')) return; r.fts = r.fts.filter(x => x !== ft); if (!ft.docRef && !S.rapports.some(x => (x.fts || []).some(y => y.id === ft.id))) DB.del('ft:' + ft.id); touch(); draw(); } }, '×')));
  };
  const inp = el('input', { type: 'file', accept: 'application/pdf,.pdf', multiple: true, style: 'display:none', onchange: async () => {
    for (const f of inp.files) {
      try { await PDFLib.PDFDocument.load(await f.arrayBuffer(), { ignoreEncryption: true }); }
      catch (e) { toast('« ' + f.name + ' » n’est pas un PDF lisible'); continue; }
      const id = uid(); await DB.set('ft:' + id, f.slice(0, f.size, 'application/pdf'));
      (r.fts = r.fts || []).push({ id, name: f.name.replace(/\.pdf$/i, ''), size: f.size });
    }
    inp.value = ''; touch(); await saveAll(); draw();
  } });
  const c = S.chantiers.find(x => x.id === r.chantierId);
  const dossier = (c.docs || []).filter(d => d.tab === 'ft' && d.ext === 'pdf');
  card.append(inp, el('div', { class: 'row', style: 'flex-wrap:wrap' },
    dossier.length ? el('button', { class: 'btn sm', onclick: () => pickFromDossier(c, r, () => { touch(); saveAll(); draw(); }) }, 'Choisir dans le dossier technique') : null,
    el('button', { class: 'btn sm sec', onclick: () => inp.click() }, dossier.length ? 'Autre PDF…' : '+ Joindre une FT (PDF)')));
  if (!dossier.length) card.append(el('div', { class: 'mu', style: 'margin-top:6px;font-size:12px' }, 'Astuce : importe le dossier technique du chantier (onglet « Dossier tech. ») pour choisir les FT en un clic.'));
  draw(); return card;
}
function loadImage(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('format non pris en charge')); i.src = src; }); }
async function shrink(file, max = 1600) {
  const u = URL.createObjectURL(file);
  try {
    const img = await loadImage(u); const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas'); cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return await new Promise(res => cv.toBlob(res, 'image/jpeg', 0.78));
  } finally { URL.revokeObjectURL(u); }
}

/* ---------- signature ---------- */
function signBlock(r, it, touch) {
  const card = el('div', { class: 'card' }, el('div', { class: 'mu', style: 'margin-bottom:6px' }, it.label));
  const box = el('div', { class: 'sig' }); card.append(box);
  const draw = () => {
    box.innerHTML = '';
    const src = r.sig === 'saved' ? S.settings.signature : r.sig;
    box.append(src ? el('img', { src, alt: 'signature' }) : el('span', { class: 'mu' }, 'Pas de signature'));
  };
  draw();
  card.append(el('div', { class: 'row', style: 'margin-top:8px' },
    S.settings.signature ? el('button', { class: 'btn sm sec', onclick: () => { r.sig = 'saved'; touch(); draw(); } }, 'Ma signature') : null,
    el('button', { class: 'btn sm sec', onclick: () => signPad(d => { r.sig = d; touch(); draw(); }) }, 'Signer ici'),
    el('button', { class: 'btn sm sec', onclick: () => { r.sig = null; touch(); draw(); } }, 'Effacer')));
  return card;
}
function signPad(done) {
  const cv = el('canvas', { class: 'pad' });
  const modal = el('div', { class: 'modal' }, el('div', { class: 'sheet' }, el('b', {}, 'Signe avec le doigt'), el('div', { style: 'height:8px' }), cv,
    el('div', { class: 'row', style: 'margin-top:10px' },
      el('button', { class: 'btn sec', onclick: () => modal.remove() }, 'Annuler'),
      el('button', { class: 'btn sec', onclick: () => ctx.clearRect(0, 0, cv.width, cv.height) }, 'Recommencer'),
      el('button', { class: 'btn', onclick: () => { const d = trimCanvas(cv); modal.remove(); if (d) done(d); } }, 'Valider'))));
  document.body.append(modal);
  const dpr = window.devicePixelRatio || 1; const rc = cv.getBoundingClientRect();
  cv.width = rc.width * dpr; cv.height = rc.height * dpr;
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr); ctx.lineWidth = 2.4; ctx.lineCap = ctx.lineJoin = 'round'; ctx.strokeStyle = '#0b2a6b';
  let down = false, last;
  const pt = e => { const b = cv.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  cv.addEventListener('pointerdown', e => { down = true; last = pt(e); cv.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.arc(last[0], last[1], 1.1, 0, 7); ctx.fillStyle = ctx.strokeStyle; ctx.fill(); });
  cv.addEventListener('pointermove', e => { if (!down) return; const p = pt(e); ctx.beginPath(); ctx.moveTo(...last); ctx.lineTo(...p); ctx.stroke(); last = p; });
  cv.addEventListener('pointerup', () => down = false); cv.addEventListener('pointercancel', () => down = false);
}
function trimCanvas(cv) {
  const ctx = cv.getContext('2d'); const { width: w, height: h } = cv; const d = ctx.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const p = 6; x0 = Math.max(0, x0 - p); y0 = Math.max(0, y0 - p); x1 = Math.min(w - 1, x1 + p); y1 = Math.min(h - 1, y1 + p);
  const o = document.createElement('canvas'); o.width = x1 - x0 + 1; o.height = y1 - y0 + 1;
  o.getContext('2d').drawImage(cv, x0, y0, o.width, o.height, 0, 0, o.width, o.height);
  return o.toDataURL('image/png');
}

/* ---------- réglages ---------- */
function viewSettings(app) {
  const st = S.settings;
  app.append(header('Réglages', el('button', { onclick: () => { saveAll(); go({ name: 'home' }); } }, '‹')));
  const m = el('main');
  const sigBox = el('div', { class: 'sig' });
  const drawSig = () => { sigBox.innerHTML = ''; sigBox.append(st.signature ? el('img', { src: st.signature, alt: 'signature' }) : el('span', { class: 'mu' }, 'Aucune signature enregistrée')); };
  drawSig();
  m.append(el('div', { class: 'card' },
    el('label', { class: 'f' }, el('span', {}, 'Ton nom (metteur au point)'), el('input', { value: st.nom, placeholder: 'Prénom Nom', oninput: e => { st.nom = e.target.value; saveSoon(); } })),
    el('label', { class: 'f' }, el('span', {}, 'Lieu par défaut pour « Lieu, Date »'), el('input', { value: st.lieu, oninput: e => { st.lieu = e.target.value; saveSoon(); } })),
    el('label', { class: 'f' }, el('span', {}, 'Texte du mail'), el('textarea', { value: st.mailText, oninput: e => { st.mailText = e.target.value; saveSoon(); } })),
    el('div', { class: 'mu', style: 'margin-bottom:6px' }, 'Ma signature (utilisée sur toutes les fiches)'), sigBox,
    el('div', { class: 'row', style: 'margin-top:8px' }, el('button', { class: 'btn sm sec', onclick: () => signPad(d => { st.signature = d; saveAll(); drawSig(); }) }, 'Enregistrer ma signature'))));
  const tokIn = el('input', { type: 'password', placeholder: 'github_pat_…', value: S.token || '', autocomplete: 'off' });
  m.append(el('h2', {}, 'Mode bureau (ordinateur)'),
    el('div', { class: 'card' }, el('p', { class: 'mu', style: 'margin-top:0' }, 'Seulement sur l’ordinateur du bureau. Avec ta clé GitHub, chaque fiche a un bouton « Publier vers les téléphones ». Ne mets jamais cette clé sur un téléphone de chantier.'),
      el('label', { class: 'f' }, el('span', {}, 'Clé GitHub (accès au dépôt mes)'), tokIn),
      el('div', { class: 'row' }, el('button', { class: 'btn sm', onclick: async () => { const t = tokIn.value.trim(); if (!t) return; try { await gh('GET', 'contents/bureau.json', null, t); S.token = t; await DB.set('ghToken', t); toast('Mode bureau activé'); render(); } catch (e) { toast('Clé refusée : ' + e.message, 4000); } } }, 'Activer'),
        S.token ? el('button', { class: 'btn sm del', onclick: async () => { S.token = null; await DB.del('ghToken'); toast('Mode bureau désactivé'); render(); } }, 'Désactiver') : null)));
  m.append(el('h2', {}, 'Sauvegarde'),
    el('div', { class: 'card' }, el('p', { class: 'mu', style: 'margin-top:0' }, 'Les fiches sont enregistrées sur ce téléphone uniquement. Exporte une sauvegarde de temps en temps (sans les photos).'),
      el('div', { class: 'row' }, el('button', { class: 'btn sm sec', onclick: exportBackup }, 'Exporter'),
        el('button', { class: 'btn sm sec', onclick: importBackup }, 'Importer'))));
  m.append(el('p', { class: 'mu', style: 'text-align:center' }, S.settings.bureauSync ? `Préparations bureau : synchronisées le ${new Date(S.settings.bureauSync).toLocaleString('fr-CH')}` : 'Préparations bureau : jamais synchronisées'),
    el('div', { style: 'text-align:center;margin-bottom:10px' }, el('button', { class: 'btn sm sec', onclick: async () => { const n = await syncBureau(true); render(); } }, 'Synchroniser maintenant')));
  m.append(el('p', { class: 'mu', style: 'text-align:center' }, `Version ${VERSION} · ${S.fiches.length} modèles de fiches`));
  app.append(m);
}
function exportBackup() {
  const data = JSON.stringify({ v: 1, settings: S.settings, chantiers: S.chantiers, rapports: S.rapports.map(r => ({ ...r, photos: {} })) });
  shareOrDownload([new File([data], `sauvegarde-MES-${today()}.json`, { type: 'application/json' })], 'Sauvegarde MES');
}
function importBackup() {
  const i = el('input', { type: 'file', accept: '.json,application/json', onchange: async () => {
    try { const d = JSON.parse(await i.files[0].text()); if (!confirm('Remplacer les données actuelles par la sauvegarde ?')) return;
      Object.assign(S, { settings: d.settings, chantiers: d.chantiers, rapports: d.rapports }); await saveAll(); toast('Sauvegarde importée'); go({ name: 'home' }); }
    catch (e) { toast('Fichier invalide'); } } });
  i.click();
}

/* ---------- génération PDF ---------- */
const tplCache = {};
/* fileRows : un modèle PDF par nombre de lignes du tableau ({n}), pour que le PDF n'ait que les lignes saisies */
function templateFile(fi, r) {
  if (!fi.fileRows || !r) return fi.file;
  const ti = fi.items.findIndex(i => i.k === 'table');
  return fi.fileRows.replace('{n}', Math.min(fi.items[ti].cells.length, Math.max(1, r.rows[ti] || 1)));
}
async function template(fi, r) { const u = templateFile(fi, r); return tplCache[u] || (tplCache[u] = await (await fetch(u)).arrayBuffer()); }
function sanitizer(font) {
  const ok = new Set(font.getCharacterSet());
  const map = { '≤': '<=', '≥': '>=', '≈': '~', '³': '3', ' ': ' ', ' ': ' ', ' ': ' ', '…': '...' };
  return s => Array.from(String(s ?? '')).map(ch => ok.has(ch.codePointAt(0)) || ch === '\n' ? ch : (map[ch] ?? (ok.has(ch.normalize('NFD').codePointAt(0)) ? ch.normalize('NFD')[0] : '?'))).join('');
}
async function buildPdf(r) {
  const { PDFDocument, StandardFonts, PDFName, rgb } = PDFLib;
  const fi = fiche(r.ficheId); const c = S.chantiers.find(x => x.id === r.chantierId);
  const doc = await PDFDocument.load(await template(fi, r));
  // numérotation automatique des lignes (numCol : 1re colonne = 1, 2, 3…)
  const vals = Object.assign({}, r.values);
  fi.items.forEach((it, i) => { if (it.k === 'table' && it.numCol) for (let j = 0; j < Math.min(it.cells.length, r.rows[i] || 1); j++) vals[it.cells[j][0]] = String(j + 1); });
  const font = await doc.embedFont(StandardFonts.Helvetica); const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const clean = sanitizer(font); const form = doc.getForm(); const pages = doc.getPages();
  const sigItems = fi.items.filter(i => i.k === 'sign');
  const checks = [];
  const multi = new Set(fi.items.filter(i => i.multi).map(i => i.f));
  for (const fld of form.getFields()) {
    const name = fld.getName();
    if (fld instanceof PDFLib.PDFCheckBox) {
      if (r.values[name]) for (const w of fld.acroField.getWidgets()) checks.push({ rect: w.getRectangle(), page: pageOfWidget(doc, w) });
      continue;
    }
    if (!(fld instanceof PDFLib.PDFTextField)) continue;
    for (const w of fld.acroField.getWidgets()) w.dict.delete(PDFName.of('MK'));
    const isSign = sigItems.some(s => s.f === name);
    const text = isSign ? '' : clean(vals[name] || '');
    const w0 = fld.acroField.getWidgets()[0].getRectangle();
    if (multi.has(name)) { fld.enableMultiline(); fld.setFontSize(9); }
    else {
      fld.disableMultiline?.();
      const wid = font.widthOfTextAtSize(text || ' ', 1);
      fld.setFontSize(Math.max(5, Math.min(9, (w0.width - 4) / wid, w0.height - 3)));
    }
    fld.setText(text);
  }
  form.updateFieldAppearances(font);
  // signature(s)
  const sigSrc = r.sig === 'saved' ? S.settings.signature : r.sig;
  for (const s of sigItems) {
    let rect = s.rect;
    if (!rect) { const w = form.getTextField(s.f).acroField.getWidgets()[0].getRectangle(); const pi = 0; const pg = pages[findPage(doc, form.getTextField(s.f))]; rect = { page: pages.indexOf(pg), x: w.x, top: pg.getHeight() - w.y - w.height, w: w.width, h: w.height }; }
    const pg = pages[rect.page]; const H = pg.getHeight();
    let top = rect.top, h = rect.h;
    const withName = !s.rect && rect.h > 40 && S.settings.nom;
    if (withName) { pg.drawText(clean(S.settings.nom), { x: rect.x + 4, y: H - top - 11, size: 8.5, font }); top += 13; h -= 15; }
    if (sigSrc) {
      const img = await doc.embedPng(sigSrc); const k = Math.min((rect.w - 8) / img.width, (h - 4) / img.height);
      const iw = img.width * k, ih = img.height * k;
      pg.drawImage(img, { x: rect.x + (rect.w - iw) / 2, y: H - top - h + (h - ih) / 2, width: iw, height: ih });
    }
  }
  form.flatten();
  // les widgets supprimés restent parfois listés dans /Annots : on nettoie pour un PDF propre
  for (const p of pages) { const an = p.node.Annots(); if (!an) continue;
    const keep = an.asArray().filter(a => !(a instanceof PDFLib.PDFRef) || doc.context.lookup(a));
    p.node.set(PDFName.of('Annots'), doc.context.obj(keep)); }
  for (const k of checks) { const pg = pages[k.page], { x, y, width: w, height: h } = k.rect, o = { thickness: 1.3, color: rgb(0, 0, 0) };
    pg.drawLine({ start: { x: x + 1.5, y: y + 1.5 }, end: { x: x + w - 1.5, y: y + h - 1.5 }, ...o }); pg.drawLine({ start: { x: x + 1.5, y: y + h - 1.5 }, end: { x: x + w - 1.5, y: y + 1.5 }, ...o }); }
  // annexe photos
  const shots = [];
  for (const [key, ids] of Object.entries(r.photos || {})) for (const id of ids) shots.push({ key, id });
  if (shots.length) {
    let pg, slot = 0;
    for (let i = 0; i < shots.length; i++) {
      const blob = await DB.get('p:' + shots[i].id); if (!blob) continue;
      if (!pg || slot === 2) {
        pg = doc.addPage([595.28, 841.89]); slot = 0;
        pg.drawText(clean(`Annexe photos – ${fi.title}`), { x: 40, y: 800, size: 13, font: bold, color: rgb(0.1, 0.4, 0.45) });
        pg.drawText(clean(chantierLabel(c)), { x: 40, y: 784, size: 9, font });
      }
      const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const boxTop = 765 - slot * 375, bw = 515, bh = 335;
      const k = Math.min(bw / img.width, bh / img.height); const iw = img.width * k, ih = img.height * k;
      pg.drawText(clean(photoCaption(fi, r, shots[i].key)), { x: 40, y: boxTop - 10, size: 9.5, font: bold });
      pg.drawImage(img, { x: 40 + (bw - iw) / 2, y: boxTop - 18 - ih, width: iw, height: ih });
      slot++;
    }
  }
  for (const ft of r.fts || []) {
    const b = ft.docRef ? await getDocBlob(ft.docRef) : await DB.get(ftKey(ft)); if (!b) { toast('FT « ' + ft.name + ' » pas téléchargée, non ajoutée', 4000); continue; }
    try { const src = await PDFLib.PDFDocument.load(await b.arrayBuffer(), { ignoreEncryption: true });
      const pp = await doc.copyPages(src, src.getPageIndices()); pp.forEach(p => doc.addPage(p)); }
    catch (e) { console.warn('FT illisible', ft.name, e); toast('FT « ' + ft.name + ' » non ajoutée (PDF protégé ou abîmé)', 4000); }
  }
  doc.setTitle(clean(`${fi.title} – ${chantierLabel(c)}`)); doc.setAuthor(clean(S.settings.nom || 'Thermaclim Energies')); doc.setCreator('MES Thermaclim');
  return doc.save();
}
function findPage(doc, fld) { return pageOfWidget(doc, fld.acroField.getWidgets()[0]); }
function pageOfWidget(doc, w) {
  const ref = w.P(); const pages = doc.getPages(); let i = pages.findIndex(p => p.ref === ref);
  if (i < 0) i = pages.findIndex(p => (p.node.Annots()?.asArray() || []).some(a => doc.context.lookup(a) === w.dict));
  return i < 0 ? 0 : i;
}
function photoCaption(fi, r, key) {
  if (key.startsWith('f:')) { const it = fi.items.find(i => i.f === key.slice(2)); return 'Photo – ' + (it ? it.label : key) + (r.values[key.slice(2)] ? ' : ' + r.values[key.slice(2)] : ''); }
  const m = key.match(/^t(\d+):r(\d+)$/); const it = fi.items[+m[1]]; const j = +m[2];
  const lab = it.rowLabels ? it.rowLabels[j] : it.numCol ? `${it.rowName || 'Ligne'} ${j + 1}${r.values[it.cells[j][1]] ? ' – ' + r.values[it.cells[j][1]] : ''}` : (r.values[it.cells[j][0]] || `Ligne ${j + 1}`);
  return 'Photo – ' + lab;
}
const fileName = (r) => { const fi = fiche(r.ficheId); const c = S.chantiers.find(x => x.id === r.chantierId);
  return `${c.code || c.nom} - MES ${fi.title}${r.titre ? ' - ' + r.titre : ''} - ${today()}.pdf`.replace(/[\\/:*?"<>|]/g, '-'); };

async function previewPdf(r) {
  await saveAll(); toast('Création du PDF…', 1200);
  try {
    const bytes = await buildGroupPdf(groupOf(r)); const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = el('a', { href: url, target: '_blank', rel: 'noopener' }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { console.error(e); toast('Erreur PDF : ' + e.message, 4000); }
}
async function sendRapports(rs, c, mode) {
  if (!rs.length) return; await saveAll(); toast('Préparation des PDF…', 1500);
  try {
    const files = [], done = new Set();
    for (const r of rs) {
      if (done.has(r)) continue; const g = r.group ? rs.filter(x => x.group === r.group) : [r]; g.forEach(x => done.add(x));
      files.push(new File([await buildGroupPdf(g)], groupName(g), { type: 'application/pdf' }));
    }
    const titles = rs.map(r => '- ' + fiche(r.ficheId).title + (r.titre ? ' (' + r.titre + ')' : '')).join('\n');
    const text = (S.settings.mailText || '').replace('{chantier}', chantierLabel(c)).replace('{fiches}', titles);
    if (IS_PC && mode === 'mail') await (MS_CLIENT ? outlookGraphDraft : mailPc)(files, `MES ${chantierLabel(c)}`, text);
    else if (IS_PC) await saveToFolder(files, c); else await shareOrDownload(files, `MES ${chantierLabel(c)}`, text);
  } catch (e) { console.error(e); toast('Erreur : ' + e.message, 4000); }
}
/* ---------- ordinateur : enregistrer directement dans le dossier du chantier ---------- */
const IS_PC = !matchMedia('(pointer: coarse)').matches;
async function chantierDir(c, change) {
  if (!window.showDirectoryPicker) return null;
  let h = change ? null : await DB.get('dir:' + c.id);
  if (h && (await h.queryPermission({ mode: 'readwrite' })) !== 'granted' && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') h = null;
  if (!h) {
    toast('Choisis le dossier du chantier où enregistrer les PDF (ex. 14. MISE EN SERVICE)', 3500);
    h = await window.showDirectoryPicker({ id: 'mes-' + c.id.slice(0, 20), mode: 'readwrite', startIn: 'documents' });
    await DB.set('dir:' + c.id, h); c.dirName = h.name; saveSoon();
  }
  return h;
}
async function saveToFolder(files, c, change, retry) {
  if (S.settings.noFolder && !change) return shareOrDownload(files);
  let dir;
  try { dir = await chantierDir(c, change); } catch (e) { if (e.name === 'AbortError') return; dir = null; }
  if (!dir) return shareOrDownload(files);
  try {
    for (const f of files) {
      const base = f.name.replace(/[\\/:*?"<>|]/g, '-');
      let name = base, k = 2;
      while (true) { try { await dir.getFileHandle(name); name = base.replace(/\.pdf$/, ` (${k++}).pdf`); } catch (e) { break; } }
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable(); await w.write(f); await w.close();
    }
    toast(`${files.length} PDF enregistré${files.length > 1 ? 's' : ''} dans « ${dir.name} »`, 3500);
  } catch (e) {
    console.error(e);
    await DB.del('dir:' + c.id); delete c.dirName; saveSoon();
    if (!retry) { toast('Ce dossier n’est plus accessible, choisis-le à nouveau', 3500); return saveToFolder(files, c, true, true); }
    S.settings.noFolder = true; saveSoon();
    await shareOrDownload(files);
    toast('Windows refuse l’écriture directe dans ce dossier (' + (e.name || e.message) + ') : PDF téléchargé à la place', 6000);
  }
}
/* PC : brouillon créé directement dans Outlook (Microsoft Graph, Mail.ReadWrite) */
const MS_CLIENT = '', MS_TENANT = '';
let MSAL = null;
const loadScript = src => new Promise((ok, ko) => { const x = document.createElement('script'); x.src = src; x.onload = ok; x.onerror = () => ko(new Error('chargement ' + src)); document.head.append(x); });
async function graphToken() {
  if (!window.msal) await loadScript('msal-browser.min.js');
  if (!MSAL) {
    MSAL = new msal.PublicClientApplication({ auth: { clientId: MS_CLIENT, authority: 'https://login.microsoftonline.com/' + MS_TENANT, redirectUri: new URL('auth.html', location.href).href }, cache: { cacheLocation: 'localStorage' } });
    await MSAL.initialize();
  }
  const req = { scopes: ['Mail.ReadWrite'] }, acc = MSAL.getAllAccounts()[0];
  if (acc) try { return (await MSAL.acquireTokenSilent({ ...req, account: acc })).accessToken; } catch (e) {}
  return (await MSAL.acquireTokenPopup(req)).accessToken;
}
async function outlookGraphDraft(files, subject, text) {
  let tok;
  try { tok = await graphToken(); } catch (e) { console.error(e); if (/cancel/i.test(e.errorCode || '')) return; toast('Connexion Microsoft impossible (' + (e.errorCode || e.message) + ') : mail classique à la place', 5000); return mailPc(files, subject, text); }
  toast('Création du brouillon Outlook…', 2500);
  const G = 'https://graph.microsoft.com/v1.0/me', H = { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' };
  const j = async r => { if (!r.ok) throw new Error('Graph ' + r.status + ' ' + (await r.text()).slice(0, 200)); return r.status === 204 ? null : r.json(); };
  const b64 = async f => { const u = new Uint8Array(await f.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin); };
  try {
    const m = await j(await fetch(G + '/messages', { method: 'POST', headers: H, body: JSON.stringify({ subject, body: { contentType: 'Text', content: text || '' } }) }));
    for (const f of files) {
      if (f.size < 3e6) { await j(await fetch(`${G}/messages/${m.id}/attachments`, { method: 'POST', headers: H, body: JSON.stringify({ '@odata.type': '#microsoft.graph.fileAttachment', name: f.name, contentType: 'application/pdf', contentBytes: await b64(f) }) })); continue; }
      const up = await j(await fetch(`${G}/messages/${m.id}/attachments/createUploadSession`, { method: 'POST', headers: H, body: JSON.stringify({ AttachmentItem: { attachmentType: 'file', name: f.name, size: f.size, contentType: 'application/pdf' } }) }));
      const CH = 9 * 327680; // morceaux multiples de 320 Kio (~2,8 Mo)
      for (let o = 0; o < f.size; o += CH) {
        const end = Math.min(o + CH, f.size);
        const r = await fetch(up.uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${o}-${end - 1}/${f.size}`, 'Content-Type': 'application/octet-stream' }, body: f.slice(o, end) });
        if (!r.ok) throw new Error('Envoi pièce jointe ' + r.status);
      }
    }
    toast('Brouillon prêt dans Outlook (dossier Brouillons), PDF joint', 6000);
  } catch (e) { console.error(e); toast('Erreur Outlook : ' + e.message + ' — mail classique à la place', 6000); return mailPc(files, subject, text); }
}
/* PC : télécharge le(s) PDF et ouvre un nouveau mail dans le logiciel de mail par défaut (Outlook classique) */
async function mailPc(files, subject, text) {
  for (const f of files) { const u = URL.createObjectURL(f); const a = el('a', { href: u, download: f.name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); }
  setTimeout(() => { location.href = 'mailto:?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent((text || '').slice(0, 1500)); }, 600);
  toast('Outlook s’ouvre : glisse le PDF téléchargé dans le mail', 6000);
}
/* Brouillon .eml (X-Unsent) : s'ouvre dans Outlook classique comme un nouveau mail, PDF déjà joints */
async function outlookDraft(files, subject, text) {
  const b64 = async f => { const u = new Uint8Array(await f.arrayBuffer()); let bin = ''; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(bin).replace(/.{76}/g, '$&\r\n'); };
  const enc = t => '=?UTF-8?B?' + btoa(unescape(encodeURIComponent(t))) + '?=';
  const B = 'mes_' + Date.now().toString(36);
  let m = `X-Unsent: 1\r\nTo: \r\nSubject: ${enc(subject)}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="${B}"\r\n\r\n`;
  m += `--${B}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa(unescape(encodeURIComponent(text || ''))).replace(/.{76}/g, '$&\r\n')}\r\n`;
  for (const f of files) m += `--${B}\r\nContent-Type: application/pdf; name="${enc(f.name)}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${enc(f.name)}"\r\n\r\n${await b64(f)}\r\n`;
  m += `--${B}--\r\n`;
  const name = subject.replace(/[\\/:*?"<>|]/g, '-') + '.eml';
  const u = URL.createObjectURL(new Blob([m], { type: 'message/rfc822' }));
  const a = el('a', { href: u, download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000);
  toast('Mail prêt : ouvre le fichier .eml téléchargé, il s’ouvre dans Outlook avec le PDF joint', 5000);
}
async function shareOrDownload(files, title, text) {
  if (IS_PC) { for (const f of files) { const u = URL.createObjectURL(f); const a = el('a', { href: u, download: f.name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 30000); } return toast('Fichier(s) téléchargé(s)'); }
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files, title, text }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  for (const f of files) { const u = URL.createObjectURL(f); const a = el('a', { href: u, download: f.name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 30000); }
  toast('Fichier(s) téléchargé(s)');
}

/* ---------- fiches préparées au bureau (bureau.json) ---------- */
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[’'`]/g, "'").replace(/[^a-z0-9%/'°]+/g, ' ').trim();
const lab = (a, b) => { const x = norm(a), y = norm(b); return x === y || (y.length >= 3 && x.startsWith(y)); };
/* Traduit une préparation lisible (libellés) en valeurs de champs PDF. Renvoie aussi les libellés non reconnus. */
function resolvePrep(fi, p) {
  const values = Object.assign({}, p.champs || {}), rows = Object.assign({}, p.lignesAffichees || {}), unknown = [];
  const fields = fi.items.filter(i => i.k === 'text');
  for (const [k, v] of Object.entries(p.valeurs || {})) {
    const it = fields.find(i => norm(i.label) === norm(k)) || fields.find(i => lab(i.label, k));
    if (it) { values[it.f] = String(v); continue; }
    const ch = fi.items.find(i => i.k === 'choice' && (norm(i.label) === norm(k) || lab(i.label, k)));
    const o = ch && ch.options.find(x => norm(x.label) === norm(v) || lab(x.label, String(v)));
    if (o) ch.options.forEach(x => values[x.f] = x === o); else unknown.push(k);
  }
  const ti = fi.items.findIndex(i => i.k === 'table'); const t = fi.items[ti];
  const col = (k) => { let j = t.cols.findIndex(c => norm(c) === norm(k)); if (j < 0) j = t.cols.findIndex(c => lab(c, k)); return j; };
  const putRow = (cells, obj, where) => {
    if (Array.isArray(obj)) obj.forEach((v, j) => { if (v != null && v !== '' && cells[j]) values[cells[j]] = String(v); });
    else for (const [k, v] of Object.entries(obj || {})) { const j = col(k); if (j >= 0) values[cells[j]] = String(v); else unknown.push(where + ' › ' + k); }
  };
  if (p.lignes && !t) unknown.push('lignes (cette fiche n’a pas de tableau)');
  else if (p.lignes && t.rowLabels) {
    for (const [k, v] of Object.entries(p.lignes)) { const j = t.rowLabels.findIndex(x => norm(x) === norm(k)) >= 0 ? t.rowLabels.findIndex(x => norm(x) === norm(k)) : t.rowLabels.findIndex(x => lab(x, k));
      if (j >= 0) putRow(t.cells[j], v, k); else unknown.push('ligne ' + k); }
  } else if (p.lignes) {
    const ls = Array.isArray(p.lignes) ? p.lignes : [];
    if (ls.length > t.cells.length) unknown.push(`${ls.length} lignes alors que la fiche n’en a que ${t.cells.length}`);
    ls.slice(0, t.cells.length).forEach((l, j) => putRow(t.cells[j], l, 'ligne ' + (j + 1)));
    rows[ti] = Math.min(t.cells.length, Math.max(1, ls.length));
  }
  return { values, rows, unknown };
}
const isPrefill = (r, f) => { const fi = fiche(r.ficheId); return fi.items.some(i => i.f === f && (i.prefill || i.k === 'sign')); };
let syncing = false;
async function syncBureau(manual) {
  if (syncing || !navigator.onLine) { if (manual) toast('Pas de réseau'); return 0; }
  syncing = true;
  try {
    const res = await fetch('bureau.json?t=' + Date.now(), { cache: 'no-store' }); if (!res.ok) throw new Error('HTTP ' + res.status);
    const B = await res.json(); let added = 0, updated = 0;
    for (const bc of B.chantiers || []) {
      let c = S.chantiers.find(x => norm(x.code) === norm(bc.code));
      if (!c) { c = { id: uid(), code: bc.code, nom: bc.nom || '', adresse: bc.adresse || '' }; S.chantiers.push(c); }
      else { if (bc.adresse && (!c.adresse || c.adresse === c.bureauAdresse || /^Villa O'Hana, 1291/.test(c.adresse))) c.adresse = bc.adresse; if (bc.nom && !c.nom) c.nom = bc.nom; }
      c.bureauAdresse = bc.adresse || c.bureauAdresse;
      if (bc.docs) updated += await syncDocs(c, bc.docs);
    }
    const ignored = new Set(S.settings.prepIgnored || []);
    // une préparation avec plus de lignes que la fiche n'en contient est découpée en plusieurs fiches (1/2, 2/2…)
    const parts = [];
    for (const p of B.fiches || []) {
      const fi = fiche(p.type), t = fi && fi.items.find(i => i.k === 'table');
      if (t && !t.rowLabels && Array.isArray(p.lignes) && p.lignes.length > t.cells.length) {
        const n = Math.ceil(p.lignes.length / t.cells.length);
        for (let k = 0; k < n; k++) parts.push({ ...p, ref: `${p.ref}#${k + 1}`, titre: `${p.titre || fi.title} (${k + 1}/${n})`, lignes: p.lignes.slice(k * t.cells.length, (k + 1) * t.cells.length) });
      } else parts.push(p);
    }
    for (const p of parts) {
      const fi = fiche(p.type); if (!fi || !p.ref) { console.warn('Préparation ignorée', p); continue; }
      const c = S.chantiers.find(x => norm(x.code) === norm(p.chantier)); if (!c) { console.warn('Chantier inconnu', p.chantier); continue; }
      const { values, rows } = resolvePrep(fi, p);
      let r = S.rapports.find(x => x.prepRef === p.ref);
      if (!r) {
        if (ignored.has(p.ref)) continue;
        r = newRapport(c, fi); r.prepRef = p.ref; r.titre = p.titre || ''; r.bureau = {};
        S.rapports.push(r); added++;
      }
      const sig = JSON.stringify(p); if (r.prepSig === sig) continue;
      // les valeurs du bureau remplacent les anciennes, sauf si le metteur au point les a modifiées
      for (const [f, v] of Object.entries(values)) {
        const old = r.bureau[f];
        if (r.values[f] == null || r.values[f] === '' || r.values[f] === old || old === undefined && r.prepSig == null) r.values[f] = v;
        r.bureau[f] = v;
      }
      for (const [i, n] of Object.entries(rows)) r.rows[i] = Math.max(r.rows[i] || 1, n);
      if (p.titre && (!r.titre || r.titre === r.prepTitre)) r.titre = p.titre; r.prepTitre = p.titre;
      let ftFail = false;
      for (const f of p.fts || []) {
        if ((r.fts || []).some(x => x.path === f.path)) continue;
        const d = (c.docs || []).find(x => x.tab === 'ft' && x.path === f.path);
        if (d) { (r.fts = r.fts || []).push({ id: uid(), docRef: d.id, name: f.name, path: f.path }); continue; }
        try { const res = await fetch(f.path); if (!res.ok) throw new Error(res.status); const blob = await res.blob();
          const id = uid(); await DB.set('ft:' + id, blob); (r.fts = r.fts || []).push({ id, name: f.name, path: f.path }); }
        catch (e) { console.warn('FT non téléchargée', f.path, e); ftFail = true; }
      }
      if (r.prepSig) updated++;
      r.prepSig = ftFail ? null : sig; r.updated = Date.now();
    }
    for (const ref of B.retirees || []) {
      const r = S.rapports.find(x => x.prepRef === ref && !x.pcRef);
      if (r && Object.entries(r.values).every(([f, v]) => !v || (r.bureau && r.bureau[f] === v) || isPrefill(r, f)) && !Object.keys(r.photos || {}).length) { S.rapports = S.rapports.filter(x => x !== r); updated++; }
    }
    S.settings.bureauSync = Date.now(); await saveAll();
    if (added || updated) toast(`${added ? added + ' fiche(s) préparée(s) reçue(s) du bureau' : ''}${added && updated ? ', ' : ''}${updated ? updated + ' mise(s) à jour' : ''}`, 3500);
    else if (manual) toast('Tout est à jour');
    return added + updated;
  } catch (e) { console.warn('Synchro bureau', e); if (manual) toast('Synchro impossible : ' + e.message); return 0; }
  finally { syncing = false; }
}

/* ---------- mode bureau : publier une fiche dans bureau.json (API GitHub) ---------- */
const REPO = 'FefeJP2002/mes';
async function gh(method, path, body, token = S.token) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { method, cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(res.status === 401 ? 'clé invalide ou expirée' : res.status === 403 || res.status === 404 ? 'la clé n’a pas accès au dépôt' : res.status === 409 ? 'conflit, réessaie' : 'erreur ' + res.status);
  return res.json();
}
const b64e = s => { const b = new TextEncoder().encode(s); let t = ''; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(t); };
const b64d = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0)));
async function editBureau(fn, message) {
  for (let essai = 0; essai < 3; essai++) {
    const cur = await gh('GET', 'contents/bureau.json?ref=main');
    const B = JSON.parse(b64d(cur.content)); B.chantiers = B.chantiers || []; B.fiches = B.fiches || [];
    fn(B);
    try { return await gh('PUT', 'contents/bureau.json', { message, sha: cur.sha, branch: 'main', content: b64e(JSON.stringify(B, null, 2) + '\n') }); }
    catch (e) { if (!/conflit/.test(e.message) || essai === 2) throw e; }
  }
}
function prepFromRapport(r) {
  const fi = fiche(r.ficheId); const skip = new Set();
  const champs = {};
  for (const it of fi.items) {
    if (it.prefill || it.k === 'sign') skip.add(it.f);
    if (it.k === 'check' || it.k === 'choice') {
      const os = it.options || [it]; os.forEach(o => skip.add(o.f));
      // choix à préparer au bureau (ex. mode de régulation), pas les conformités
      if (it.k === 'choice' && !os.some(o => /conforme/i.test(o.label)) && os.some(o => r.values[o.f])) os.forEach(o => champs[o.f] = !!r.values[o.f]);
    }
  }
  for (const [f, v] of Object.entries(r.values)) if (!skip.has(f) && typeof v === 'string' && v.trim()) champs[f] = v;
  return { champs, lignesAffichees: { ...r.rows } };
}
async function publishToPhones(r) {
  if (!navigator.onLine) return toast('Pas de réseau');
  const fi = fiche(r.ficheId), c = S.chantiers.find(x => x.id === r.chantierId);
  if (!c.code) return toast('Indique d’abord le n° de dossier du chantier');
  const ref = r.pcRef || 'pc-' + r.id; const { champs, lignesAffichees } = prepFromRapport(r);
  if (!Object.keys(champs).length) return toast('Aucune valeur à publier');
  await saveAll(); toast('Publication…', 1500);
  try {
    const fts = [];
    for (const ft of r.fts || []) {
      if (ft.docRef && !ft.path) { const d = (c.docs || []).find(x => x.id === ft.docRef); if (d && d.path) ft.path = d.path; }
      if (!ft.path) {
        const b = await DB.get(ftKey(ft)); if (!b) continue;
        const buf = await b.arrayBuffer();
        const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 20);
        const path = `ft/${h}.pdf`;
        let exists = true; try { await gh('GET', 'contents/' + path + '?ref=main'); } catch (e) { exists = false; }
        if (!exists) { toast('Envoi de la FT « ' + ft.name + ' »…', 2000); let t = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 8192) t += String.fromCharCode(...u.subarray(i, i + 8192));
          await gh('PUT', 'contents/' + path, { message: 'FT : ' + ft.name, branch: 'main', content: btoa(t) }); }
        ft.path = path;
      }
      fts.push({ name: ft.name, path: ft.path });
    }
    await editBureau(B => {
      let bc = B.chantiers.find(x => norm(x.code) === norm(c.code));
      if (!bc) B.chantiers.push(bc = { code: c.code }); bc.nom = c.nom || bc.nom; if (c.adresse) bc.adresse = c.adresse;
      const p = { ref, chantier: c.code, type: fi.id, titre: r.titre || '', champs, lignesAffichees };
      if (fts.length) p.fts = fts;
      const i = B.fiches.findIndex(x => x.ref === ref); if (i >= 0) B.fiches[i] = p; else B.fiches.push(p);
    }, `Bureau : ${chantierLabel(c)} – ${fi.title}${r.titre ? ' (' + r.titre + ')' : ''}`);
    // sur ce PC, la fiche devient la fiche « bureau » (pas de doublon à la synchro)
    r.pcRef = r.prepRef = ref; r.pcPub = Date.now(); r.bureau = { ...champs };
    r.prepSig = JSON.stringify(Object.assign({ ref, chantier: c.code, type: fi.id, titre: r.titre || '', champs, lignesAffichees }, fts.length ? { fts } : {})); r.prepTitre = r.titre || '';
    await saveAll(); render(); toast('Publiée : elle arrivera sur les téléphones d’ici 1 à 2 minutes', 3500);
  } catch (e) { toast('Publication impossible : ' + e.message, 4000); }
}
async function unpublishFromPhones(r) {
  if (!confirm('Retirer cette fiche des téléphones ? Elle disparaîtra des téléphones qui ne l’ont pas encore modifiée.')) return;
  try {
    await editBureau(B => { B.fiches = B.fiches.filter(x => x.ref !== r.pcRef); B.retirees = [...new Set([...(B.retirees || []), r.pcRef])]; }, 'Bureau : fiche retirée');
    delete r.pcRef; delete r.pcPub; delete r.prepRef; delete r.prepSig; r.bureau = {}; await saveAll(); render(); toast('Retirée');
  } catch (e) { toast('Impossible : ' + e.message, 4000); }
}

/* ---------- plans & schémas par chantier ---------- */
const DOC_CATS = ['Architecte', 'Bureau d’études', 'Thermaclim', 'Autres'];
/* les documents du bureau ne sont téléchargés qu'à la première ouverture (ou avec « Tout télécharger ») */
function findDoc(id) { for (const c of S.chantiers) { const d = (c.docs || []).find(x => x.id === id); if (d) return d; } return null; }
async function getDocBlob(id) {
  let b = await DB.get('doc:' + id); if (b) return b;
  const d = findDoc(id); if (!d || !d.path || !navigator.onLine) return null;
  try { const res = await fetch(d.path); if (!res.ok) return null; b = await res.blob(); await DB.set('doc:' + id, b); d.dl = true; saveSoon(); return b; } catch (e) { return null; }
}
function openBlob(key, name) {
  // En ligne : on ouvre directement le fichier publié (synchrone, sinon Safari iPhone bloque la fenêtre)
  if (key.startsWith('doc:')) {
    const d = findDoc(key.slice(4));
    if (d && d.path && navigator.onLine) { window.open(new URL(d.path, location.href).href, '_blank'); getDocBlob(d.id); return; }
  }
  // Hors ligne : fenêtre dans l'appli avec un vrai lien à toucher
  const box = el('div', { class: 'mu' }, 'Ouverture…');
  const modal = el('div', { class: 'modal', onclick: e => { if (e.target === modal) close(); } }, el('div', { class: 'sheet' }, el('b', {}, name || 'Document'), el('div', { style: 'height:10px' }), box));
  let u = null; const close = () => { modal.remove(); if (u) setTimeout(() => URL.revokeObjectURL(u), 60000); };
  document.body.append(modal);
  (async () => {
    const b = key.startsWith('doc:') ? await getDocBlob(key.slice(4)) : await DB.get(key);
    box.innerHTML = '';
    if (!b) { box.append(el('div', {}, 'Document pas encore téléchargé sur ce téléphone : ouvre-le une fois avec du réseau (ou « Tout télécharger »).'), el('div', { style: 'height:10px' }), el('button', { class: 'btn sec wide', onclick: close }, 'Fermer')); return; }
    const blob = b.type ? b : new Blob([b], { type: 'application/pdf' }); u = URL.createObjectURL(blob);
    const fname = (name || 'document').replace(/[\\/:*?"<>|]/g, '_') + (blob.type === 'application/pdf' ? '.pdf' : '');
    box.append(el('a', { class: 'btn wide', href: u, target: '_blank', rel: 'noopener', style: 'text-decoration:none;margin-bottom:8px' }, 'Ouvrir le PDF'));
    const file = new File([blob], fname, { type: blob.type || 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) box.append(el('button', { class: 'btn sec wide', style: 'margin-bottom:8px', onclick: () => navigator.share({ files: [file] }).catch(() => {}) }, 'Partager / Enregistrer'));
    box.append(el('button', { class: 'btn sec wide', onclick: close }, 'Fermer'));
  })();
}
async function hashPath(dir, buf, ext) {
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 20);
  return `${dir}/${h}.${ext}`;
}
async function uploadFile(path, buf, label) {
  let exists = true; try { await gh('GET', 'contents/' + path + '?ref=main'); } catch (e) { exists = false; }
  if (exists) return;
  let t = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 8192) t += String.fromCharCode(...u.subarray(i, i + 8192));
  await gh('PUT', 'contents/' + path, { message: label, branch: 'main', content: btoa(t) });
}
const docsToBureau = c => (c.docs || []).filter(d => d.path).map(d => Object.assign({ cat: d.cat, name: d.name, path: d.path }, d.tab === 'ft' ? { tab: 'ft' } : {}, d.size ? { size: d.size } : {}));
async function pushChantierDocs(c) {
  await editBureau(B => { let bc = B.chantiers.find(x => norm(x.code) === norm(c.code)); if (!bc) B.chantiers.push(bc = { code: c.code, nom: c.nom, adresse: c.adresse });
    bc.docs = docsToBureau(c); }, `Plans : ${chantierLabel(c)}`);
}
async function addDocs(c, files, tab, catOf) {
  const pc = !!S.token;
  if (pc && !c.code) return toast('Indique d’abord le n° de dossier du chantier');
  const ok = [...files].filter(f => /\.(pdf|png|jpe?g)$/i.test(f.name));
  if (!ok.length) return toast('Aucun PDF ou image trouvé');
  let sent = 0, i = 0;
  for (const f of ok) {
    i++; const buf = await f.arrayBuffer(); const ext = (f.name.split('.').pop() || 'pdf').toLowerCase();
    const d = { id: uid(), tab, cat: catOf(f), name: f.name.replace(/\.[^.]+$/, ''), ext, dl: true, size: f.size };
    if ((c.docs || []).some(x => (x.tab || 'plans') === tab && x.cat === d.cat && x.name === d.name)) continue;
    await DB.set('doc:' + d.id, new Blob([buf], { type: f.type || (ext === 'pdf' ? 'application/pdf' : 'image/' + ext) }));
    if (pc) { try { toast(`Envoi ${i}/${ok.length} : ${d.name}`, 2500); d.path = await hashPath('docs', buf, ext); await uploadFile(d.path, buf, 'Doc : ' + d.name); sent++; }
      catch (e) { delete d.path; toast('Envoi impossible : ' + e.message, 4000); } }
    (c.docs = c.docs || []).push(d);
  }
  if (sent) { try { await pushChantierDocs(c); toast(`${sent} document(s) envoyé(s) sur les téléphones`, 3500); } catch (e) { toast('Erreur : ' + e.message, 4000); } }
  await saveAll(); render();
}
function docsView(c, tab = 'plans') {
  const wrap = el('div', {});
  const pc = !!S.token; const isFt = tab === 'ft';
  const mine = (c.docs || []).filter(d => (d.tab || 'plans') === tab);
  wrap.append(el('p', { class: 'mu', style: 'margin:4px' }, pc
    ? (isFt ? 'Mode bureau : importe le dossier « Fiches techniques » du chantier. Les sous-dossiers deviennent des rubriques et tout part sur les téléphones.' : 'Mode bureau : les documents ajoutés ici sont envoyés sur les téléphones (consultables hors ligne).')
    : (isFt ? 'Fiches techniques du matériel, consultables hors ligne. On peut les joindre aux fiches de MES.' : 'Plans et schémas du chantier, consultables hors ligne. Ceux ajoutés au bureau arrivent tout seuls.')));
  if (isFt) {
    const dir = el('input', { type: 'file', multiple: true, webkitdirectory: true, style: 'display:none', onchange: () => addDocs(c, dir.files, 'ft', f => { const p = (f.webkitRelativePath || '').split('/'); return p.length > 2 ? p[p.length - 2].replace(/^\d+[.\s-]*/, '') : 'Général'; }) });
    const fl = el('input', { type: 'file', multiple: true, accept: 'application/pdf,.pdf', style: 'display:none', onchange: () => addDocs(c, fl.files, 'ft', () => 'Général') });
    wrap.append(dir, fl, el('div', { class: 'row', style: 'margin:8px 0' },
      el('button', { class: 'btn', onclick: () => dir.click() }, 'Importer un dossier'), el('button', { class: 'btn sec', onclick: () => fl.click() }, 'Ajouter des PDF')));
    if (!mine.length) wrap.append(el('div', { class: 'empty' }, 'Aucune fiche technique pour ce chantier.'));
  }
  const missing = mine.filter(d => d.path && !d.dl);
  if (missing.length) { const mo = Math.round(missing.reduce((a, d) => a + (d.size || 0), 0) / 1e6);
    wrap.append(el('div', { class: 'card burnote row' }, el('span', { class: 'mu', style: 'flex:1' }, `${missing.length} document(s) pas encore sur ce téléphone${mo ? ' (~' + mo + ' Mo)' : ''}. Ils se téléchargent quand tu les ouvres.`),
      el('button', { class: 'btn sm', style: 'flex:0 0 auto', onclick: async e => { if (!navigator.onLine) return toast('Pas de réseau'); e.target.disabled = true; let k = 0;
        for (const d of missing) { e.target.textContent = `${++k}/${missing.length}…`; await getDocBlob(d.id); } await saveAll(); toast('Disponible hors ligne'); render(); } }, 'Tout télécharger'))); }
  const cats = isFt ? [...new Set(mine.map(d => d.cat))].sort((a, b) => a.localeCompare(b, 'fr')) : DOC_CATS;
  for (const cat of cats) {
    const ds = mine.filter(d => d.cat === cat);
    wrap.append(el('h2', {}, cat));
    const card = el('div', { class: 'card' });
    if (!ds.length) card.append(el('div', { class: 'mu', style: 'margin-bottom:8px' }, 'Aucun document.'));
    for (const d of ds) card.append(el('div', { class: 'row', style: 'margin-bottom:8px' },
      el('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer', onclick: () => openBlob('doc:' + d.id, d.name) }, (d.ext === 'pdf' ? (isFt ? '📄 ' : '📐 ') : '🖼 ') + d.name + (d.path && !d.dl ? ' ☁︎' : '')),
      el('button', { class: 'btn sm sec', style: 'flex:0 0 auto', onclick: () => openBlob('doc:' + d.id, d.name) }, 'Ouvrir'),
      (!d.path || pc) ? el('button', { class: 'btn sm del', style: 'flex:0 0 auto', onclick: async () => {
        if (!confirm('Retirer « ' + d.name + ' »' + (d.path ? ' de tous les téléphones' : '') + ' ?')) return;
        c.docs = c.docs.filter(x => x !== d); DB.del('doc:' + d.id);
        if (d.path && pc) { try { await pushChantierDocs(c); toast('Retiré des téléphones'); } catch (e) { toast('Erreur : ' + e.message, 4000); } }
        await saveAll(); render(); } }, '×') : null));
    const inp = el('input', { type: 'file', accept: 'application/pdf,.pdf,image/*', multiple: true, style: 'display:none', onchange: () => addDocs(c, inp.files, tab, () => cat) });
    card.append(inp, el('button', { class: 'btn sm sec', onclick: () => inp.click() }, '+ Ajouter'));
    if (isFt) card.lastChild.remove(), card.lastChild.remove();
    wrap.append(card);
  }
  return wrap;
}
async function syncDocs(c, list) {
  let n = 0; c.docs = c.docs || [];
  const k = d => (d.tab || 'plans') + '|' + d.cat + '|' + d.path; const want = new Set(list.map(k));
  for (const d of c.docs.filter(d => d.path && !want.has(k(d)))) { DB.del('doc:' + d.id); c.docs = c.docs.filter(x => x !== d); n++; }
  for (const d of list) {
    const have = c.docs.find(x => k(x) === k(d));
    if (have) { have.name = d.name; continue; }
    c.docs.push({ id: uid(), tab: d.tab || 'plans', cat: d.cat, name: d.name, path: d.path, ext: d.path.split('.').pop(), size: d.size }); n++;
  }
  return n;
}

/* ---------- démarrage ---------- */
async function init() {
  try { S.fiches = await (await fetch('fiches.json')).json(); }
  catch (e) { document.getElementById('app').textContent = 'Impossible de charger les modèles. Ouvre l’appli une fois avec du réseau.'; return; }
  S.settings = Object.assign({ nom: '', lieu: 'Genève', signature: null,
    mailText: 'Bonjour,\n\nVeuillez trouver ci-joint les fiches de mise en service pour le chantier {chantier} :\n{fiches}\n\nMeilleures salutations' }, await DB.get('settings') || {});
  S.chantiers = await DB.get('chantiers') || DEFAULT_CHANTIERS.map(parseChantier);
  S.rapports = await DB.get('rapports') || [];
  S.token = await DB.get('ghToken') || null;
  await saveAll();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  window.addEventListener('online', render); window.addEventListener('offline', render);
  window.addEventListener('pagehide', saveAll); document.addEventListener('visibilitychange', () => document.hidden && saveAll());
  render();
  syncBureau().then(n => { if (n) render(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncBureau().then(n => { if (n) render(); }); });
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    // dès qu'une nouvelle version est installée, on recharge pour l'afficher tout de suite
    const had = !!navigator.serviceWorker.controller; let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && !reloaded) { reloaded = true; saveAll().then(() => location.reload()); } });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update(); }));
  }
}
init();

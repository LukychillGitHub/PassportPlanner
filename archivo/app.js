// Archivo de solo lectura del pasaporte. Todo lo que se muestra (datos y fotos)
// está cifrado con AES-GCM; la clave se desbloquea con la contraseña (PBKDF2) y
// se descifra en el navegador. No hay servidor ni base de datos detrás.
'use strict';

const KEY_STORAGE = 'passport-archivo-clave';
const MEDALS = ['🥇', '🥈', '🥉'];

const state = {
  key: null,
  data: null,
  tab: 'pasaporte',
  category: 'Todas',
  topId: null,
  topView: 'general',
  topUser: 'todos',
};

// ---------- utilidades ----------

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToB64(bytes) {
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin);
}

function storageGet() {
  try {
    return localStorage.getItem(KEY_STORAGE);
  } catch {
    return null;
  }
}

function storageSet(value) {
  try {
    if (value) localStorage.setItem(KEY_STORAGE, value);
    else localStorage.removeItem(KEY_STORAGE);
  } catch {
    // Modo privado o almacenamiento bloqueado: simplemente no se recuerda.
  }
}

// Crea un elemento. Los textos siempre van con textContent: los datos nunca se
// interpretan como HTML.
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const dateFormat = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'long', year: 'numeric' });
const shortDate = new Intl.DateTimeFormat('es-AR', { day: '2-digit', month: '2-digit', year: '2-digit' });

function formatDate(iso, short) {
  if (!iso) return '';
  return (short ? shortDate : dateFormat).format(new Date(iso));
}

function stars(rating) {
  const value = Math.max(0, Math.min(5, rating || 0));
  return el('span', { class: 'stars', 'aria-label': `${value} de 5` }, '★'.repeat(value) + '☆'.repeat(5 - value));
}

function memberName(id) {
  const member = state.data.members.find((m) => m.id === id);
  return member ? member.name : 'Alguien';
}

// ---------- cifrado ----------

async function fetchBytes(path) {
  const response = await fetch(path, { cache: 'force-cache' });
  if (!response.ok) throw new Error(`No se pudo cargar ${path}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function decrypt(key, bytes) {
  const iv = bytes.slice(0, 12);
  const body = bytes.slice(12);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, body));
}

async function keyFromPassword(password) {
  const meta = await (await fetch('datos/clave.json', { cache: 'no-cache' })).json();
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveKey',
  ]);
  const wrappingKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64ToBytes(meta.salt), iterations: meta.iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(meta.iv) },
    wrappingKey,
    b64ToBytes(meta.wrappedKey)
  );
  return new Uint8Array(raw);
}

async function importDataKey(raw) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

async function loadData(key) {
  const plain = await decrypt(key, await fetchBytes('datos/pasaporte.bin'));
  return JSON.parse(new TextDecoder().decode(plain));
}

const photoCache = new Map();

function photoUrl(id) {
  if (!photoCache.has(id)) {
    photoCache.set(
      id,
      fetchBytes(`datos/fotos/${id}.bin`)
        .then((bytes) => decrypt(state.key, bytes))
        .then((plain) => URL.createObjectURL(new Blob([plain], { type: 'image/jpeg' })))
    );
  }
  return photoCache.get(id);
}

// Imagen que se descifra recién cuando está por aparecer en pantalla.
const lazyObserver =
  'IntersectionObserver' in window
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            lazyObserver.unobserve(entry.target);
            showPhoto(entry.target);
          }
        },
        { rootMargin: '400px 200px' }
      )
    : null;

function showPhoto(img) {
  photoUrl(img.dataset.photo)
    .then((url) => {
      img.src = url;
      img.classList.add('loaded');
    })
    .catch(() => img.classList.add('failed'));
}

function photo(id, className, alt) {
  const img = el('img', { class: `photo ${className || ''}`, alt: alt || '', 'data-photo': id });
  if (lazyObserver) lazyObserver.observe(img);
  else showPhoto(img);
  return img;
}

// ---------- desbloqueo ----------

async function unlockWithRaw(raw, remember) {
  const key = await importDataKey(raw);
  const data = await loadData(key);
  state.key = key;
  state.data = data;
  state.topId = data.tops[0] ? data.tops[0].id : null;
  if (remember) storageSet(bytesToB64(raw));
  render();
}

async function tryRememberedKey() {
  const saved = storageGet();
  if (!saved) return false;
  try {
    await unlockWithRaw(b64ToBytes(saved), false);
    return true;
  } catch {
    storageSet(null);
    return false;
  }
}

function setupLock() {
  const form = document.getElementById('lock-form');
  const input = document.getElementById('password');
  const button = document.getElementById('unlock');
  const error = document.getElementById('lock-error');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    error.textContent = '';
    button.disabled = true;
    button.textContent = 'Abriendo...';
    try {
      const raw = await keyFromPassword(input.value.trim());
      await unlockWithRaw(raw, document.getElementById('remember').checked);
    } catch (e) {
      error.textContent =
        e && e.name === 'OperationError'
          ? 'Contraseña incorrecta. Probá de nuevo.'
          : 'No se pudo abrir el pasaporte. Revisá la conexión y probá de nuevo.';
      button.disabled = false;
      button.textContent = 'Abrir el pasaporte';
      input.select();
    }
  });
  input.focus();
}

function lock() {
  storageSet(null);
  location.reload();
}

// ---------- pantallas ----------

function render() {
  const app = document.getElementById('app');
  app.replaceChildren(header(), el('div', { class: 'content' }, currentTab()), tabBar());
  window.scrollTo(0, 0);
}

function rerenderContent() {
  const content = document.querySelector('.content');
  content.replaceChildren(currentTab());
}

function header() {
  const { passport, pages } = state.data;
  return el(
    'header',
    { class: 'top-bar' },
    el(
      'div',
      { class: 'top-title' },
      el('span', { class: 'eyebrow' }, 'Pasaporte'),
      el('h1', null, passport.name)
    ),
    el('button', { class: 'ghost', onclick: lock, title: 'Cerrar en este dispositivo' }, 'Cerrar'),
    el(
      'p',
      { class: 'top-meta' },
      `${pages.length} sellos · desde el ${formatDate(passport.createdAt)}`
    )
  );
}

function tabBar() {
  const tabs = [
    ['pasaporte', '📘', 'Pasaporte'],
    ['tops', '🏆', 'Tops'],
    ['nosotros', '🤝', 'Nosotros'],
  ];
  return el(
    'nav',
    { class: 'tab-bar' },
    tabs.map(([id, icon, label]) =>
      el(
        'button',
        {
          class: state.tab === id ? 'tab active' : 'tab',
          'aria-current': state.tab === id ? 'page' : null,
          onclick: () => {
            state.tab = id;
            render();
          },
        },
        el('span', { class: 'tab-icon', 'aria-hidden': 'true' }, icon),
        label
      )
    )
  );
}

function currentTab() {
  if (state.tab === 'tops') return topsTab();
  if (state.tab === 'nosotros') return usTab();
  return passportTab();
}

function chips(options, selected, onSelect) {
  return el(
    'div',
    { class: 'chips', role: 'tablist' },
    options.map(([value, label]) =>
      el(
        'button',
        {
          class: value === selected ? 'chip active' : 'chip',
          role: 'tab',
          'aria-selected': value === selected ? 'true' : 'false',
          onclick: () => onSelect(value),
        },
        label
      )
    )
  );
}

// --- Pasaporte ---

function passportTab() {
  const { pages } = state.data;
  const categories = ['Todas', ...new Set(pages.map((p) => p.category).filter(Boolean))];
  const visible = state.category === 'Todas' ? pages : pages.filter((p) => p.category === state.category);
  return el(
    'section',
    null,
    chips(
      categories.map((c) => [c, c]),
      state.category,
      (value) => {
        state.category = value;
        rerenderContent();
      }
    ),
    el(
      'div',
      { class: 'pages' },
      visible.map((page) => pageCard(page, pages.indexOf(page) + 1))
    )
  );
}

function gallery(photos, label) {
  if (!photos.length) return null;
  const track = el(
    'div',
    { class: 'gallery-track' },
    photos.map((id, i) =>
      el(
        'button',
        { class: 'gallery-item', onclick: () => openViewer(photos, i, label), 'aria-label': `Ver foto ${i + 1}` },
        photo(id, '', `${label} — foto ${i + 1}`)
      )
    )
  );
  const counter = el('span', { class: 'gallery-counter' }, photos.length > 1 ? `1 / ${photos.length}` : '');
  if (photos.length > 1) {
    track.addEventListener(
      'scroll',
      () => {
        const index = Math.round(track.scrollLeft / track.clientWidth);
        counter.textContent = `${index + 1} / ${photos.length}`;
      },
      { passive: true }
    );
  }
  return el('div', { class: 'gallery' }, track, photos.length > 1 ? counter : null);
}

function pageCard(page, number) {
  const stamp = page.stamp;
  return el(
    'article',
    { class: 'page' },
    el(
      'div',
      { class: 'page-head' },
      el('span', { class: 'page-number' }, `Hoja ${number}`),
      page.category ? el('span', { class: 'category' }, page.category) : null
    ),
    el('h2', null, page.title),
    page.description ? el('p', { class: 'description' }, page.description) : null,
    stamp ? gallery(stamp.photos, page.title) : null,
    stamp
      ? el(
          'div',
          { class: 'stamp-row' },
          el(
            'div',
            { class: 'seal', 'aria-hidden': 'true' },
            el('span', { class: 'seal-top' }, 'Sellado'),
            el('span', { class: 'seal-date' }, formatDate(stamp.createdAt, true))
          ),
          el(
            'div',
            { class: 'stamp-info' },
            stars(stamp.rating),
            el('span', { class: 'muted' }, `Sellado por ${memberName(stamp.sealedBy)} · ${formatDate(stamp.createdAt)}`)
          )
        )
      : el('p', { class: 'muted' }, 'Pendiente'),
    stamp && stamp.note ? el('blockquote', { class: 'note' }, stamp.note) : null
  );
}

// --- Visor de fotos a pantalla completa ---

function openViewer(photos, start, label) {
  const track = el(
    'div',
    { class: 'viewer-track' },
    photos.map((id, i) => el('div', { class: 'viewer-slide' }, photo(id, 'viewer-photo', `${label} — foto ${i + 1}`)))
  );
  const counter = el('span', { class: 'viewer-counter' }, `${start + 1} / ${photos.length}`);
  const close = () => {
    viewer.remove();
    document.removeEventListener('keydown', onKey);
    document.body.classList.remove('no-scroll');
  };
  const go = (delta) => track.scrollBy({ left: delta * track.clientWidth, behavior: 'smooth' });
  const onKey = (event) => {
    if (event.key === 'Escape') close();
    if (event.key === 'ArrowRight') go(1);
    if (event.key === 'ArrowLeft') go(-1);
  };
  const viewer = el(
    'div',
    { class: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': label },
    el(
      'div',
      { class: 'viewer-bar' },
      el('span', { class: 'viewer-title' }, label),
      counter,
      el('button', { class: 'viewer-close', onclick: close, 'aria-label': 'Cerrar' }, '✕')
    ),
    track
  );
  track.addEventListener(
    'scroll',
    () => {
      counter.textContent = `${Math.round(track.scrollLeft / track.clientWidth) + 1} / ${photos.length}`;
    },
    { passive: true }
  );
  document.addEventListener('keydown', onKey);
  document.body.classList.add('no-scroll');
  document.body.append(viewer);
  requestAnimationFrame(() => {
    track.scrollLeft = start * track.clientWidth;
  });
}

// --- Tops ---

// Misma cuenta que la app: cada persona ordena los lugares en cada categoría;
// el 1º suma 1 punto, el 2º suma 2… Menos puntos, más arriba. Los lugares que
// alguien no ordenó en una categoría que sí ordenó quedan últimos para esa
// persona. Empates comparten puesto.
function computeRanking(top, categoryId, userId) {
  const placeIds = new Set(top.places.map((p) => p.id));
  const categoryIds = categoryId ? [categoryId] : top.categories.map((c) => c.id);
  const userIds = userId ? [userId] : [...new Set(top.rankings.map((r) => r.userId))];
  const totals = new Map();
  let anyRanking = false;
  for (const cat of categoryIds) {
    for (const user of userIds) {
      const ranking = top.rankings.find((r) => r.categoryId === cat && r.userId === user);
      if (!ranking) continue;
      const ordered = [];
      for (const id of ranking.placeIds) if (placeIds.has(id) && !ordered.includes(id)) ordered.push(id);
      if (!ordered.length) continue;
      anyRanking = true;
      const points = new Map(ordered.map((id, i) => [id, i + 1]));
      placeIds.forEach((id) => {
        if (!points.has(id)) points.set(id, ordered.length + 1);
      });
      points.forEach((value, id) => totals.set(id, (totals.get(id) || 0) + value));
    }
  }
  const sorted = [...top.places].sort((a, b) => {
    const pa = totals.get(a.id);
    const pb = totals.get(b.id);
    if (pa !== undefined && pb !== undefined && pa !== pb) return pa - pb;
    if (pa === undefined && pb !== undefined) return 1;
    if (pb === undefined && pa !== undefined) return -1;
    return a.name.localeCompare(b.name, 'es');
  });
  let previousPoints;
  let previousRank = 0;
  return sorted.map((place, index) => {
    const points = totals.get(place.id);
    if (!anyRanking || points === undefined) return { place, rank: 0 };
    const rank = points === previousPoints ? previousRank : index + 1;
    previousPoints = points;
    previousRank = rank;
    return { place, rank };
  });
}

function topsTab() {
  const { tops, members } = state.data;
  if (!tops.length) return el('p', { class: 'empty' }, 'No hay tops guardados.');
  const top = tops.find((t) => t.id === state.topId) || tops[0];
  const views = [['general', 'General'], ...top.categories.map((c) => [c.id, c.name])];
  const users = [['todos', 'Todos'], ...members.map((m) => [m.id, m.name])];
  const ranking = computeRanking(
    top,
    state.topView === 'general' ? undefined : state.topView,
    state.topUser === 'todos' ? undefined : state.topUser
  );
  const rerender = () => rerenderContent();
  return el(
    'section',
    null,
    tops.length > 1
      ? chips(
          tops.map((t) => [t.id, `${t.emoji} ${t.title}`]),
          top.id,
          (value) => {
            state.topId = value;
            state.topView = 'general';
            rerender();
          }
        )
      : null,
    el('div', { class: 'top-header' }, el('span', { class: 'top-emoji', 'aria-hidden': 'true' }, top.emoji), el('h2', null, top.title)),
    chips(views, state.topView, (value) => {
      state.topView = value;
      rerender();
    }),
    chips(users, state.topUser, (value) => {
      state.topUser = value;
      rerender();
    }),
    el(
      'ol',
      { class: 'ranking' },
      ranking.map(({ place, rank }) =>
        el(
          'li',
          null,
          el(
            'button',
            { class: 'ranking-row', onclick: () => openPlace(place, rank) },
            el('span', { class: rank >= 1 && rank <= 3 ? 'rank medal' : 'rank' }, rank === 0 ? '—' : rank <= 3 ? MEDALS[rank - 1] : `${rank}º`),
            place.photos[0] ? photo(place.photos[0], 'thumb', '') : el('span', { class: 'thumb empty-thumb', 'aria-hidden': 'true' }, '🍽️'),
            el('span', { class: 'place-name' }, place.name),
            place.photos.length ? el('span', { class: 'muted small' }, `📷 ${place.photos.length}`) : null
          )
        )
      )
    )
  );
}

function openPlace(place, rank) {
  const close = () => {
    sheet.remove();
    document.body.classList.remove('no-scroll');
  };
  const sheet = el(
    'div',
    { class: 'sheet-backdrop', onclick: (event) => event.target === sheet && close() },
    el(
      'div',
      { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': place.name },
      el('button', { class: 'sheet-close', onclick: close, 'aria-label': 'Cerrar' }, '✕'),
      el('span', { class: 'eyebrow' }, rank > 0 ? `${rank}º en esta vista` : 'Sin ordenar'),
      el('h2', null, place.name),
      place.photos.length ? gallery(place.photos, place.name) : el('p', { class: 'muted' }, 'Sin fotos de este lugar.')
    )
  );
  document.body.classList.add('no-scroll');
  document.body.append(sheet);
}

// --- Nosotros ---

function usTab() {
  const { members, ratings } = state.data;
  return el(
    'section',
    { class: 'us' },
    members.map((member) => {
      const received = ratings.filter((r) => r.rateeId === member.id);
      return el(
        'article',
        { class: 'profile' },
        member.photo ? photo(member.photo, 'avatar', member.name) : el('div', { class: 'avatar empty-avatar' }, member.name.slice(0, 1)),
        el('h2', null, member.name),
        member.bio ? el('p', { class: 'bio' }, member.bio) : null,
        received.map((r) =>
          el(
            'div',
            { class: 'received' },
            el('span', { class: 'eyebrow' }, `Lo que le dio ${memberName(r.raterId)}`),
            stars(r.rating),
            r.note ? el('blockquote', { class: 'note' }, r.note) : null
          )
        )
      );
    })
  );
}

// ---------- inicio ----------

(async function start() {
  if (!window.crypto || !crypto.subtle) {
    document.getElementById('lock-error').textContent =
      'Este navegador no puede abrir el pasaporte. Probá con Safari o Chrome actualizados.';
    return;
  }
  if (await tryRememberedKey()) return;
  setupLock();
})();

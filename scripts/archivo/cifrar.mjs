// Arma el archivo cifrado del pasaporte que sirve la carpeta archivo/.
//
//   ARCHIVO_CLAVE=... node scripts/archivo/cifrar.mjs crear <datos.json> <carpeta-fotos> archivo/datos
//     Cifra el export de la base (datos.json) y las fotos (por nombre de archivo)
//     con una clave nueva al azar, protegida con la contraseña.
//
//   ARCHIVO_CLAVE_ACTUAL=... ARCHIVO_CLAVE_NUEVA=... node scripts/archivo/cifrar.mjs cambiar-clave archivo/datos
//     Cambia la contraseña sin volver a cifrar nada: solo reescribe clave.json.
//
// Formato: cada .bin es IV (12 bytes) + AES-GCM. clave.json guarda la clave de
// los datos cifrada con una clave derivada de la contraseña (PBKDF2-SHA256).
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

const { subtle } = globalThis.crypto;
const getRandomValues = (array) => globalThis.crypto.getRandomValues(array);
const ITERATIONS = 600000;

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

async function wrappingKey(password, salt, iterations, usage) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

async function writeKeyFile(dir, password, rawKey) {
  const salt = getRandomValues(new Uint8Array(16));
  const iv = getRandomValues(new Uint8Array(12));
  const kek = await wrappingKey(password, salt, ITERATIONS, 'encrypt');
  const wrapped = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, kek, rawKey));
  const meta = { version: 1, iterations: ITERATIONS, salt: b64(salt), iv: b64(iv), wrappedKey: b64(wrapped) };
  writeFileSync(join(dir, 'clave.json'), JSON.stringify(meta, null, 2) + '\n');
}

async function encrypt(key, bytes) {
  const iv = getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

function requirePassword(name) {
  const value = (process.env[name] || '').trim();
  if (value.length < 12) throw new Error(`Falta ${name} (mínimo 12 caracteres).`);
  return value;
}

// Pasa el export crudo de la base al formato que muestra la página. Las fotos se
// reemplazan por un id al azar que apunta a fotos/<id>.bin.
function buildModel(raw, photoId) {
  const photos = (urls) => (urls || []).map(photoId).filter(Boolean);
  const passport = raw.passports[0];
  const stampByActivity = new Map((raw.stamps || []).map((s) => [s.activity_id, s]));
  return {
    passport: { name: passport.name, createdAt: passport.created_at },
    members: raw.members.map((m) => {
      const profile = raw.profiles.find((p) => p.id === m.user_id) || {};
      return {
        id: m.user_id,
        name: profile.name || 'Sin nombre',
        bio: profile.bio || '',
        photo: profile.photo_url ? photoId(profile.photo_url) : null,
      };
    }),
    pages: (raw.activities || []).map((a) => {
      const stamp = stampByActivity.get(a.id);
      return {
        id: a.id,
        title: a.title,
        description: a.description || '',
        category: a.category || '',
        createdAt: a.created_at,
        stamp: stamp
          ? {
              rating: stamp.rating,
              note: stamp.note || '',
              createdAt: stamp.created_at,
              sealedBy: stamp.sealed_by,
              photos: photos(stamp.photo_urls),
            }
          : null,
      };
    }),
    ratings: (raw.companion_ratings || []).map((r) => ({
      raterId: r.rater_id,
      rateeId: r.ratee_id,
      rating: r.rating,
      note: r.note || '',
      updatedAt: r.updated_at,
    })),
    tops: (raw.tops || []).map((t) => ({
      id: t.id,
      title: t.title,
      emoji: t.emoji,
      categories: (raw.top_categories || [])
        .filter((c) => c.top_id === t.id)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((c) => ({ id: c.id, name: c.name })),
      places: (raw.top_places || [])
        .filter((p) => p.top_id === t.id)
        .map((p) => ({
          id: p.id,
          name: p.name,
          photos: photos((raw.top_place_photos || []).filter((ph) => ph.place_id === p.id).map((ph) => ph.url)),
        })),
      rankings: (raw.top_rankings || [])
        .filter((r) => r.top_id === t.id)
        .map((r) => ({ categoryId: r.category_id, userId: r.user_id, placeIds: r.place_ids })),
    })),
  };
}

async function create(dataPath, photosDir, outDir) {
  const password = requirePassword('ARCHIVO_CLAVE');
  const raw = JSON.parse(readFileSync(dataPath, 'utf8'));
  const rawKey = getRandomValues(new Uint8Array(32));
  const key = await subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, 'fotos'), { recursive: true });

  const ids = new Map();
  const missing = [];
  const localOnly = [];
  const photoId = (url) => {
    // Una ruta del teléfono (file://) es una foto que nunca llegó a subirse:
    // no existe en ningún lado más que en ese celular.
    if (!/^https?:\/\//.test(url)) {
      localOnly.push(url);
      return null;
    }
    const file = basename(new URL(url).pathname);
    if (!ids.has(file)) {
      let bytes;
      try {
        bytes = readFileSync(join(photosDir, file));
      } catch {
        missing.push(file);
        ids.set(file, null);
        return null;
      }
      ids.set(file, { id: Buffer.from(getRandomValues(new Uint8Array(9))).toString('hex'), bytes });
    }
    return ids.get(file)?.id ?? null;
  };

  const model = buildModel(raw, photoId);
  for (const entry of ids.values()) {
    if (entry) writeFileSync(join(outDir, 'fotos', `${entry.id}.bin`), await encrypt(key, entry.bytes));
  }
  writeFileSync(join(outDir, 'pasaporte.bin'), await encrypt(key, new TextEncoder().encode(JSON.stringify(model))));
  await writeKeyFile(outDir, password, rawKey);

  const stamped = model.pages.filter((p) => p.stamp).length;
  console.log(`Hojas: ${model.pages.length} (${stamped} selladas) · Tops: ${model.tops.length} · Fotos cifradas: ${[...ids.values()].filter(Boolean).length}`);
  if (localOnly.length) console.log(`Fotos que nunca se subieron (se omiten): ${localOnly.length}`);
  if (missing.length) {
    console.error(`Faltan ${missing.length} fotos: ${missing.join(', ')}`);
    process.exitCode = 1;
  }
}

async function changePassword(outDir) {
  const current = requirePassword('ARCHIVO_CLAVE_ACTUAL');
  const next = requirePassword('ARCHIVO_CLAVE_NUEVA');
  const meta = JSON.parse(readFileSync(join(outDir, 'clave.json'), 'utf8'));
  const kek = await wrappingKey(current, Buffer.from(meta.salt, 'base64'), meta.iterations, 'decrypt');
  const rawKey = new Uint8Array(
    await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(meta.iv, 'base64') }, kek, Buffer.from(meta.wrappedKey, 'base64'))
  );
  await writeKeyFile(outDir, next, rawKey);
  console.log('Contraseña cambiada.');
}

const [command, ...args] = process.argv.slice(2);
if (command === 'crear' && args.length === 3) await create(...args);
else if (command === 'cambiar-clave' && args.length === 1) await changePassword(...args);
else {
  console.error('Uso: cifrar.mjs crear <datos.json> <carpeta-fotos> <salida> | cambiar-clave <salida>');
  process.exitCode = 2;
}

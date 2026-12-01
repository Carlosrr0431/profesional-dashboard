/**
 * Google Places API (New) — política de facturación estricta.
 *
 * ╔══════════════════════════════════════════════════════════════╗
 * ║  SKUs permitidos                                             ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  Autocomplete Requests   con caché: la misma búsqueda no se cobra otra vez ║
 * ║  Place Details Essentials (IDs Only)  mask = "id"            ║
 * ║    · Verificación barata de placeId sin coordenadas          ║
 * ║  Place Details Essentials  mask = id,formattedAddress,       ║
 * ║                                   location,types             ║
 * ║    · Única fuente de coordenadas                             ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  PROHIBIDO                                                   ║
 * ║    · displayName → dispara Place Details Pro                 ║
 * ║    · Text Search, Find Place, Nearby Search                  ║
 * ║    · Legacy Places API (maps.googleapis.com/maps/api/place)  ║
 * ║    · Google Geocoding API                                     ║
 * ╚══════════════════════════════════════════════════════════════╝
 *
 * GESTIÓN DE SESIONES (evita cobro por keystroke):
 *   1. Crear sessionToken al abrir un campo de búsqueda.
 *   2. Pasar el mismo token en TODOS los keystrokes de esa sesión.
 *   3. Pasar el token en la llamada de Place Details que cierra la sesión.
 *   4. NO reutilizar el token después del Place Details → crear uno nuevo.
 *
 * CACHÉ (orden de consulta para Place Details):
 *   1. placeDetailsCache  — in-memory, proceso actual, TTL 6 h
 *   2. persistentCacheProvider — Supabase google_place_details_cache
 *   3. Google Place Details Essentials — solo si los dos anteriores fallan
 */

const {
  isWithinSaltaCapital,
  isWithinServiceArea,
  hasUsableGeoPoint,
  omitUnusablePin,
  SALTA_CAPITAL_BOUNDS,
  SALTA_SERVICE_BOUNDS,
  preferSaltaCapitalFirst,
  isOutsideSaltaCapitalSuggestion,
  queryNamesCoveredLocality,
  SALTA_CENTER_LAT,
  SALTA_CENTER_LNG,
} = require('./mapConfig');

const { cachedPoiMatches, placeQueryTokens } = require('./placesBudget');

const {
  parseStreetIntersection,
  intersectionHitMatches,
  pickPrimaryHouseNumber,
  applyStreetNameExpansions,
} = require('../salta-address');

const PLACES_NEW_BASE = 'https://places.googleapis.com/v1';

const PLACES_TIMEOUT_MS = 8000;
const AUTOCOMPLETE_TTL_MS = 45 * 1000;
const LABEL_CACHE_TTL_MS = 30 * 60 * 1000;
const PLACE_DETAILS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_ITEMS = 300;

/** Google devuelve como máximo 5 sugerencias por request de Autocomplete. */
const AUTOCOMPLETE_MAX_SUGGESTIONS = 5;

/**
 * Búsqueda ampliada (`expand`): como Google corta en 5, un lugar con muchas
 * sucursales se explora por zonas de Salta Capital (cada zona saturada se
 * subdivide en 4). Los topes acotan costo (cada request se factura aparte si
 * la sesión no termina en Place Details) y latencia.
 */
const EXPAND_MAX_REQUESTS = 40;
const EXPAND_MAX_DEPTH = 3;
const EXPAND_MAX_LIMIT = 60;
const EXPAND_TIME_BUDGET_MS = 6000;
const EXPAND_ZONE_TIMEOUT_MS = 4000;

/** Palabras de la consulta que no identifican al lugar (la búsqueda ya es de Salta Capital). */
const QUERY_NOISE_TOKENS = new Set(['salta', 'capital', 'argentina']);

/** Tipos de Google que describen calles/zonas, no lugares (POI). */
const ADDRESS_ONLY_TYPES = new Set([
  'route', 'street_address', 'street_number', 'geocode', 'intersection',
  'premise', 'subpremise', 'plus_code', 'political', 'postal_code', 'country',
  'locality', 'sublocality', 'sublocality_level_1', 'neighborhood',
  'administrative_area_level_1', 'administrative_area_level_2',
]);

function serviceAreaRestriction() {
  return {
    rectangle: {
      low: {
        latitude: SALTA_SERVICE_BOUNDS.south,
        longitude: SALTA_SERVICE_BOUNDS.west,
      },
      high: {
        latitude: SALTA_SERVICE_BOUNDS.north,
        longitude: SALTA_SERVICE_BOUNDS.east,
      },
    },
  };
}

function restrictionForQuery(text) {
  // Calle + altura sin localidad: solo Capital, para que "Güemes 700" no salte a otra ciudad.
  // Lugar, zona o pueblo nombrado: todo el valle hasta Cafayate.
  const number = pickPrimaryHouseNumber(text);
  if (number != null && !queryNamesCoveredLocality(text)) return SALTA_CAPITAL_RESTRICTION;
  return serviceAreaRestriction();
}

/** Restricción dura para calles ambiguas: solo Salta Capital. */
const SALTA_CAPITAL_RESTRICTION = {
  rectangle: {
    low: {
      latitude: SALTA_CAPITAL_BOUNDS.south,
      longitude: SALTA_CAPITAL_BOUNDS.west,
    },
    high: {
      latitude: SALTA_CAPITAL_BOUNDS.north,
      longitude: SALTA_CAPITAL_BOUNDS.east,
    },
  },
};

/** Origen para ranking (como el viewport de Google Maps centrado en Capital). */
const SALTA_CAPITAL_ORIGIN = {
  latitude: SALTA_CENTER_LAT,
  longitude: SALTA_CENTER_LNG,
};

/** Ciudades fuera de la zona de cobertura. Los pueblos del valle y Cafayate sí entran. */
const OUTSIDE_SALTA_CAPITAL_SUBTITLE = [
  /jujuy/,
  /\brosario de la frontera\b/,
  /\bmetan\b/,
  /\btartagal\b/,
  /\boran\b/,
  /\bcolonia santa rosa\b/,
  /\blas lajitas\b/,
  /\bembarcacion\b/,
  /\baguaray\b/,
  /\bpichanal\b/,
  /\bsan antonio de los cobres\b/,
];

/**
 * SKU: Place Details Essentials — mínimo para coords + dirección + tipo de POI.
 * Sin displayName (dispara Place Details Pro).
 */
const AUTOCOMPLETE_FIELD_MASK = [
  'suggestions.placePrediction.placeId',
  'suggestions.placePrediction.structuredFormat',
  'suggestions.placePrediction.text',
  'suggestions.placePrediction.types',
].join(',');

const PLACE_DETAILS_ESSENTIALS_MASK = 'id,formattedAddress,location,types';

/**
 * SKU: Place Details Essentials (IDs Only) — solo devuelve el placeId canónico.
 * Uso: verificar que un placeId sigue siendo válido sin pagar Essentials completo.
 */
const PLACE_DETAILS_IDS_ONLY_MASK = 'id';

const FORBIDDEN_PLACE_DETAILS_FIELDS = [
  'displayName',
  'googleMapsUri',
  'rating',
  'userRatingCount',
  'reviews',
  'photos',
  'websiteUri',
  'nationalPhoneNumber',
  'regularOpeningHours',
  'businessStatus',
  'priceLevel',
  'editorialSummary',
];

const FORBIDDEN_URL_PATTERNS = [
  /textsearch/i,
  /findplacefromtext/i,
  /places:searchText/i,
  /searchNearby/i,
  /maps\.googleapis\.com\/maps\/api\/place/i,
  /maps\.googleapis\.com\/maps\/api\/geocode/i,
];

const autocompleteCache = new Map();
const placeLabelCache = new Map();
const placeDetailsCache = new Map();
const inFlightAutocomplete = new Map();
const inFlightPlaceDetails = new Map();
const activeSessions = new Map();

function normalizeQuery(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function foldText(text) {
  return normalizeQuery(String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
}

function getCached(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return hit.data;
}

function setCached(map, key, data, ttlMs) {
  map.set(key, { data, expiresAt: Date.now() + ttlMs });
  if (map.size > CACHE_MAX_ITEMS) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

function readGoogleApiKey() {
  if (typeof process === 'undefined' || !process.env) return '';
  return String(
    process.env.GOOGLE_MAPS_API_KEY
    || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY
    || '',
  ).trim();
}

function isGoogleConfigured() {
  return Boolean(readGoogleApiKey());
}

function isGooglePlaceId(placeId) {
  return String(placeId || '').startsWith('google:');
}

function fixCommonPoiTypos(query) {
  const text = String(query || '').trim();
  if (!text) return text;
  return text
    .replace(/\bshoping\b/ig, 'shopping')
    .replace(/\bshopin\b/ig, 'shopping')
    .replace(/\bsho+p+i+n+g\b/ig, 'shopping')
    .replace(/\bjarava\b/ig, 'Jaraba')
    .replace(/\bfransisca\b/ig, 'Francisca')
    .replace(/\bmonoblok\b/ig, 'monoblock')
    .replace(/\bmonobloq\b/ig, 'monoblock')
    .replace(/\bogigg?ins\b/ig, 'Higgins')
    .replace(/\bo['’]?higgins\b/ig, 'O Higgins');
}

function biasAutocompleteInputToSaltaCapital(input) {
  const text = String(input || '').trim();
  if (!text) return text;
  if (queryNamesCoveredLocality(text)) {
    return /\bargentina\b/i.test(text) ? text : `${text}, Salta, Argentina`;
  }
  if (/salta\s*capital/i.test(text)) return text;
  if (/,\s*salta\s*,\s*argentina\s*$/i.test(text)) {
    return text.replace(/,\s*salta\s*,\s*argentina\s*$/i, ', Salta Capital, Argentina');
  }
  if (/,\s*salta\s*$/i.test(text)) {
    return text.replace(/,\s*salta\s*$/i, ', Salta Capital');
  }
  if (!/\b(salta|argentina|jujuy)\b/i.test(text)) {
    return `${text}, Salta Capital`;
  }
  return text;
}

let placesBudget = null;

function setPlacesBudget(provider) {
  placesBudget = provider || null;
}

/** Anota la llamada si hay contador. Un tope o un error de la base no frenan la búsqueda. */
async function notePlacesCall() {
  if (!placesBudget?.tryConsume) return false;
  try {
    await placesBudget.tryConsume();
  } catch {
    // El conteo es informativo.
  }
  return true;
}

function assertAllowedUrl(url) {
  if (FORBIDDEN_URL_PATTERNS.some((pattern) => pattern.test(url))) {
    throw new Error('Endpoint de Google Places prohibido por política de costos');
  }
}

function assertPlaceDetailsEssentialsMask(fieldMask) {
  const normalized = String(fieldMask || '').replace(/\s/g, '');
  const fields = normalized.split(',').filter(Boolean);
  if (!fields.length) {
    throw new Error('Field mask vacío para Place Details');
  }
  for (const forbidden of FORBIDDEN_PLACE_DETAILS_FIELDS) {
    if (normalized.includes(forbidden)) {
      throw new Error(`Campo prohibido en Place Details (Pro): ${forbidden}`);
    }
  }
  if (!fields.includes('location')) {
    throw new Error('Place Details Essentials requiere el campo location');
  }
}

function assertPlaceDetailsIdsOnlyMask(fieldMask) {
  const normalized = String(fieldMask || '').replace(/\s/g, '');
  if (normalized !== 'id') {
    throw new Error('IDs Only mask debe ser exactamente "id"');
  }
}

function createSessionToken() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function registerAutocompleteSession(sessionToken) {
  const token = String(sessionToken || '').trim();
  if (!token) return createSessionToken();
  const existing = activeSessions.get(token) || { requestCount: 0, completed: false };
  existing.requestCount += 1;
  activeSessions.set(token, existing);
  return token;
}

function completeSession(sessionToken) {
  const token = String(sessionToken || '').trim();
  if (!token) return;
  const existing = activeSessions.get(token) || { requestCount: 0, completed: false };
  existing.completed = true;
  activeSessions.set(token, existing);
}

function resolveSessionToken(options = {}) {
  const explicit = String(options?.sessionToken || '').trim();
  if (explicit) return explicit;
  return createSessionToken();
}

function cleanAutocompleteSubtitle(text) {
  return String(text || '')
    .replace(/,?\s*Argentina\s*$/i, '')
    .replace(/,?\s*A4400\s*$/i, '')
    .trim();
}

function isOutsideSaltaCapitalSubtitle(subtitle, query = '') {
  const folded = foldText(cleanAutocompleteSubtitle(subtitle));
  if (!folded) return false;
  if (queryNamesCoveredLocality(query) && queryNamesCoveredLocality(subtitle)) return false;
  return OUTSIDE_SALTA_CAPITAL_SUBTITLE.some((pattern) => pattern.test(folded));
}

function cachePlaceLabel(rawPlaceId, label) {
  const id = String(rawPlaceId || '').trim();
  if (!id || !label?.title) return;
  setCached(placeLabelCache, id, label, LABEL_CACHE_TTL_MS);
}

function lookupPlaceLabel(rawPlaceId) {
  const id = String(rawPlaceId || '').replace(/^google:/, '').trim();
  return getCached(placeLabelCache, id);
}

function parseFormattedAddressParts(formattedAddress) {
  const parts = String(formattedAddress || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return { title: '', subtitle: '' };

  const title = parts[0] || '';
  const subtitle = parts
    .slice(1)
    .filter((part) => !/^salta$/i.test(part) && !/^argentina$/i.test(part) && !/^a4400/i.test(part))
    .join(', ');

  return { title, subtitle };
}

function mapGoogleTypes(types) {
  const t = Array.isArray(types) ? types : [];
  if (t.some((x) => ['hospital', 'doctor', 'health'].includes(x))) return { osmClass: 'amenity', osmType: 'hospital' };
  if (t.some((x) => ['university', 'school', 'primary_school'].includes(x))) return { osmClass: 'amenity', osmType: 'university' };
  if (t.includes('shopping_mall')) return { osmClass: 'shop', osmType: 'mall' };
  if (t.includes('stadium')) return { osmClass: 'leisure', osmType: 'stadium' };
  if (t.includes('museum')) return { osmClass: 'tourism', osmType: 'museum' };
  if (t.some((x) => ['bus_station', 'transit_station'].includes(x))) return { osmClass: 'amenity', osmType: 'bus_station' };
  if (t.includes('airport')) return { osmClass: 'aeroway', osmType: 'aerodrome' };
  if (t.includes('pharmacy')) return { osmClass: 'amenity', osmType: 'pharmacy' };
  if (t.some((x) => ['bank', 'atm'].includes(x))) return { osmClass: 'amenity', osmType: 'bank' };
  if (t.some((x) => ['supermarket', 'grocery_or_supermarket'].includes(x))) return { osmClass: 'amenity', osmType: 'supermarket' };
  if (t.some((x) => ['restaurant', 'cafe', 'food', 'ice_cream_shop'].includes(x))) return { osmClass: 'amenity', osmType: 'restaurant' };
  if (t.includes('gas_station')) return { osmClass: 'amenity', osmType: 'fuel' };
  return { osmClass: 'amenity', osmType: 'poi' };
}

function scoreAutocompleteSuggestion(mainText, secondaryText, query) {
  const q = foldText(query);
  const title = foldText(mainText);
  const subtitle = foldText(secondaryText);
  let score = 0;
  if (title === q) score += 4.2;
  else if (title.startsWith(q)) score += 2.8;
  else if (title.includes(q)) score += 1.9;
  if (subtitle.includes(q)) score += 0.7;
  if (isOutsideSaltaCapitalSubtitle(secondaryText)) score -= 6;
  else if (subtitle.includes('salta capital') || (subtitle.includes('salta') && !subtitle.includes('san lorenzo'))) {
    score += 2.4;
  }
  return score;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractStreetAndNumber(query) {
  const raw = String(query || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;

  const withAl = raw.match(
    /^([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.'-]+(?:\s+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.'-]+)*)\s+al\s+(\d{1,5}[a-zA-Z]?)$/i,
  );
  if (withAl) {
    return { street: withAl[1].trim(), number: withAl[2].trim() };
  }

  const simple = raw.match(
    /^([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.'-]+(?:\s+[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.'-]+)*)\s+(\d{1,5}[a-zA-Z]?)$/i,
  );
  if (!simple) return null;

  return { street: simple[1].trim(), number: simple[2].trim() };
}

function getSuggestionText(item) {
  return String(item?.title || item?.poiName || item?.formattedAddress || '').trim();
}

function hasStreetNumber(item, number) {
  const text = foldText(getSuggestionText(item));
  const numPattern = new RegExp(`\\b${escapeRegex(number)}\\b`);
  return numPattern.test(text);
}

function isDoctorAGuemesWithNumber(item, number) {
  const text = foldText(getSuggestionText(item));
  const numPattern = new RegExp(`\\b${escapeRegex(number)}\\b`);
  return (
    numPattern.test(text)
    && /\b(dr\.?\s*a\.?\s*guemes|doctor\s+a\.?\s*guemes)\b/.test(text)
    && !/\badolfo\s+guemes\b/.test(text)
  );
}

function pickDoctorAGuemesHit(hits, number) {
  const withNumber = (hits || []).filter((item) => isDoctorAGuemesWithNumber(item, number));
  if (!withNumber.length) return null;

  return withNumber.find((item) => {
    const subtitle = foldText(item?.subtitle || '');
    return subtitle.includes('salta') && !subtitle.includes('villa san lorenzo');
  }) || withNumber[0];
}

async function enrichGuemesStreetNumberResults(items, query, sessionToken, limit) {
  const parsed = extractStreetAndNumber(query);
  if (!parsed || !/\bguemes\b/i.test(parsed.street)) {
    return items.slice(0, limit);
  }

  const withNumber = items.filter((item) => hasStreetNumber(item, parsed.number));
  const base = withNumber.length ? withNumber : items;

  const seen = new Set();
  const results = [];
  for (const item of base) {
    const key = item?.placeId || foldText(getSuggestionText(item));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    results.push(item);
  }

  if (!results.some((item) => isDoctorAGuemesWithNumber(item, parsed.number))) {
    const suggestions = await placesAutocompleteRequest(`doctor a guemes ${parsed.number}`, sessionToken);
    const doctorHits = suggestions
      .map((item, index) => ({
        ...mapAutocompletePrediction(item?.placePrediction, sessionToken, `doctor a guemes ${parsed.number}`),
        _index: index,
      }))
      .filter(Boolean)
      .filter((item) => !isOutsideSaltaCapitalSubtitle(item.subtitle, query));
    const doctorA = pickDoctorAGuemesHit(doctorHits, parsed.number);
    const key = doctorA?.placeId;
    if (doctorA && key && !seen.has(key)) {
      results.splice(Math.min(3, results.length), 0, doctorA);
      seen.add(key);
    }
  }

  return results.slice(0, limit);
}

function mergeKnownPlaces(googleList, known) {
  const primary = Array.isArray(googleList) ? googleList : [];
  const seen = new Set(primary.map((item) => String(item?.placeId || '')).filter(Boolean));
  const extra = (known || []).filter((item) => {
    const id = String(item?.placeId || '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [...primary, ...extra];
}

/** La lista de Google va primero, en su orden. Lo local que no esté, detrás. */
function mergeGoogleFirst(google, local, limit) {
  const seen = new Set();
  const out = [];
  const push = (item) => {
    const id = String(item?.placeId || '').trim();
    const label = `${item?.title || ''}|${item?.subtitle || ''}`.toLowerCase();
    const key = id || label;
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };
  for (const item of google || []) push(item);
  for (const item of local || []) push(item);
  const cap = Number(limit);
  return Number.isFinite(cap) && cap > 0 ? out.slice(0, cap) : out;
}

function mapAutocompletePrediction(prediction, sessionToken, query) {
  const rawId = String(prediction?.placeId || '').trim();
  if (!rawId) return null;

  const mainText = String(prediction?.structuredFormat?.mainText?.text || '').trim();
  const secondaryText = cleanAutocompleteSubtitle(
    prediction?.structuredFormat?.secondaryText?.text || '',
  );
  const types = Array.isArray(prediction?.types) ? prediction.types : [];
  const { osmClass, osmType } = mapGoogleTypes(types);

  const address = secondaryText ? `${mainText}, ${secondaryText}` : mainText;
  cachePlaceLabel(rawId, { title: mainText, subtitle: secondaryText, address });

  return {
    placeId: `google:${rawId}`,
    poiName: mainText,
    title: mainText,
    subtitle: secondaryText,
    formattedAddress: secondaryText || mainText,
    importance: 0.75,
    osmClass,
    osmType,
    address: { city: 'Salta' },
    sessionToken,
    types,
    distanceMeters: typeof prediction?.distanceMeters === 'number' ? prediction.distanceMeters : null,
    _score: scoreAutocompleteSuggestion(mainText, secondaryText, query),
  };
}

async function placesAutocompleteRequest(
  input,
  sessionToken,
  restriction = SALTA_CAPITAL_RESTRICTION,
  timeoutMs = PLACES_TIMEOUT_MS,
) {
  const text = String(input || '').trim();
  if (!text || !isGoogleConfigured()) return [];
  if (!await notePlacesCall()) return [];

  const key = readGoogleApiKey();
  const url = `${PLACES_NEW_BASE}/places:autocomplete`;
  assertAllowedUrl(url);

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': AUTOCOMPLETE_FIELD_MASK,
      },
      body: JSON.stringify({
        input: queryNamesCoveredLocality(text) ? biasAutocompleteInputToSaltaCapital(text) : text,
        sessionToken,
        includedRegionCodes: ['ar'],
        languageCode: 'es',
        locationRestriction: queryNamesCoveredLocality(text)
          ? (restriction || restrictionForQuery(text))
          : SALTA_CAPITAL_RESTRICTION,
      }),
      signal: controller?.signal,
    });

    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data?.suggestions) ? data.suggestions : [];
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Ubicación de quien busca, solo si cae dentro de Salta Capital (si no, se ignora). */
function normalizeNearOrigin(near) {
  const latitude = Number(near?.latitude);
  const longitude = Number(near?.longitude);
  return isWithinServiceArea(latitude, longitude) ? { latitude, longitude } : null;
}

/**
 * Ordena de más cerca a más lejos y marca `byDistance` para que la capa superior
 * conserve este orden. Si algún resultado no trae distancia, no reordena.
 */
function bareSurnameExpansion(text) {
  const folded = foldText(text);
  const words = folded
    .replace(/\b\d{1,5}\b/g, ' ')
    .replace(/\b(salta|capital|argentina)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words || words.includes(' ')) return '';
  const expanded = applyStreetNameExpansions(text);
  if (foldText(expanded) === folded) return '';
  return expanded;
}

function titleHasExpandedName(title, expanded) {
  const tokens = foldText(expanded)
    .replace(/\b\d{1,5}\b/g, ' ')
    .split(' ')
    .filter((token) => token.length >= 4);
  const name = foldText(title);
  return tokens.length > 0 && tokens.every((token) => name.includes(token));
}

/** "alvear 700" no trae la calle; "Marcelo T. de Alvear 700" sí. Esa va primera. */
function expansionWasChecked(list) {
  return (list || []).some((item) => item && item._expanded === true && !item.placeId);
}

function withoutExpansionMark(list) {
  return (list || []).filter((item) => !(item && item._expanded === true && !item.placeId));
}

/** La marca vive solo en la caché guardada. El pasajero no la ve. */
function withExpansionMark(list) {
  return [...withoutExpansionMark(list), { _expanded: true }];
}

async function withExpandedStreet(text, named, sessionToken) {
  const expanded = bareSurnameExpansion(text);
  const list = Array.isArray(named) ? named : [];
  if (!expanded || list.some((item) => titleHasExpandedName(item?.title, expanded))) return list;
  const extra = await placesAutocompleteRequest(
    expanded,
    sessionToken,
    SALTA_CAPITAL_RESTRICTION,
    PLACES_TIMEOUT_MS,
  );
  const mapped = extra
    .map((item) => mapAutocompletePrediction(item?.placePrediction, sessionToken, text))
    .filter(Boolean)
    .filter((item) => titleHasExpandedName(item.title, expanded))
    .map(({ _score, ...rest }) => rest);
  if (!mapped.length) return list;
  const seen = new Set(mapped.map((item) => item.placeId));
  const token = foldText(text).split(' ').find((part) => part.length >= 4 && !/^\d+$/.test(part));
  const merged = [...mapped, ...list.filter((item) => !seen.has(item.placeId))];
  if (!token) return merged;
  const mentioned = merged.filter((item) => foldText(`${item.title} ${item.subtitle}`).includes(token));
  return mentioned.length ? mentioned : merged;
}

/**
 * Ordena de más cerca a más lejos y marca `byDistance` para que la capa superior
 * conserve este orden. Si algún resultado no trae distancia, no reordena.
 */
function orderByDistance(items) {
  if (!items.length || !items.every((item) => Number.isFinite(item.distanceMeters))) return items;
  return items
    .map((item) => ({ ...item, byDistance: true }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters);
}

/** Divide un rectángulo `{ low, high }` en sus 4 cuadrantes. */
function splitRectangle({ low, high }) {
  const midLat = (low.latitude + high.latitude) / 2;
  const midLng = (low.longitude + high.longitude) / 2;
  return [
    { low: { latitude: low.latitude, longitude: low.longitude }, high: { latitude: midLat, longitude: midLng } },
    { low: { latitude: low.latitude, longitude: midLng }, high: { latitude: midLat, longitude: high.longitude } },
    { low: { latitude: midLat, longitude: low.longitude }, high: { latitude: high.latitude, longitude: midLng } },
    { low: { latitude: midLat, longitude: midLng }, high: { latitude: high.latitude, longitude: high.longitude } },
  ];
}

/**
 * Solo vale la pena explorar por zonas si Google llenó su tope (puede haber más)
 * y la búsqueda es un lugar por nombre (ej. "grido"), no una calle, una calle con
 * altura ni un comercio que apareció solo porque su dirección contiene el texto.
 */
function shouldExpandAutocomplete(text, suggestions) {
  if (text.length < 3 || suggestions.length < AUTOCOMPLETE_MAX_SUGGESTIONS) return false;
  if (extractStreetAndNumber(text)) return false;

  const tokens = foldText(text)
    .split(' ')
    .filter((token) => token.length >= 2 && !QUERY_NOISE_TOKENS.has(token));
  if (tokens.length === 0) return false;

  const nameMatches = suggestions.filter((item) => {
    const prediction = item?.placePrediction;
    const isPlace = (prediction?.types || []).some((type) => !ADDRESS_ONLY_TYPES.has(type));
    const name = foldText(prediction?.structuredFormat?.mainText?.text);
    return isPlace && tokens.every((token) => name.includes(token));
  }).length;
  return nameMatches * 2 >= suggestions.length;
}

/**
 * Repite la búsqueda restringida a zonas de Salta Capital. Una zona que vuelve
 * a llenar el tope se subdivide en 4. Mismo sessionToken en todos los requests:
 * si el usuario elige un resultado, la sesión se cierra con Place Details.
 */
async function expandAutocompleteByZones(text, sessionToken, rootSuggestions, origin = null) {
  const byPlaceId = new Map();
  const collect = (suggestions) => {
    for (const item of suggestions) {
      const placeId = item?.placePrediction?.placeId;
      if (placeId && !byPlaceId.has(placeId)) byPlaceId.set(placeId, item);
    }
  };
  collect(rootSuggestions);

  const deadline = Date.now() + EXPAND_TIME_BUDGET_MS;
  let requests = 1; // el request raíz ya se hizo
  let zones = splitRectangle(SALTA_CAPITAL_RESTRICTION.rectangle);

  for (let depth = 1; depth <= EXPAND_MAX_DEPTH && zones.length > 0; depth += 1) {
    if (Date.now() >= deadline) break;
    const batch = zones.slice(0, EXPAND_MAX_REQUESTS - requests);
    if (batch.length === 0) break;
    requests += batch.length;

    const responses = await Promise.all(batch.map((rectangle) => (
      placesAutocompleteRequest(text, sessionToken, { rectangle }, EXPAND_ZONE_TIMEOUT_MS, origin)
    )));

    zones = [];
    responses.forEach((suggestions, index) => {
      collect(suggestions);
      if (suggestions.length >= AUTOCOMPLETE_MAX_SUGGESTIONS) zones.push(...splitRectangle(batch[index]));
    });
  }

  return [...byPlaceId.values()];
}

/**
 * Si el lugar ya se eligió alguna vez, la lista sale con su punto.
 * No llama a Google: solo lee la ficha guardada.
 */
async function attachCachedCoordinates(list) {
  const items = Array.isArray(list) ? list : [];
  if (!placesBudget?.lookupPlace) return { items, filled: false };
  let filled = false;
  const next = await Promise.all(items.map(async (item) => {
    if (!item || hasUsableGeoPoint(item.lat, item.lng) || !isGooglePlaceId(item.placeId)) return item;
    const details = await placesBudget.lookupPlace(item.placeId).catch(() => null);
    if (!details || !hasUsableGeoPoint(details.lat, details.lng)) return item;
    filled = true;
    return {
      ...item,
      lat: Number(details.lat),
      lng: Number(details.lng),
      formattedAddress: item.formattedAddress || details.formattedAddress || item.address,
      title: item.title || details.title || null,
      subtitle: item.subtitle || details.subtitle || null,
    };
  }));
  return { items: next, filled };
}

/**
 * SKU: Autocomplete (New) — devuelve sugerencias estilo Google Maps sin coords.
 *
 * BILLING: El sessionToken agrupa TODOS los keystrokes de la sesión en un único
 * cargo que se consolida con el Place Details final.
 * El cache NO incluye sessionToken en la clave — misma query en distintas sesiones
 * devuelve el resultado cacheado y re-inyecta el sessionToken actual, ahorrando
 * una llamada a Google por sesión repetida.
 */
async function autocompleteAddressSalta(query, limit = 8, options = {}) {
  const text = applyStreetNameExpansions(fixCommonPoiTypos(String(query || '').trim()));
  if (!text || text.length < 2 || !isGoogleConfigured()) return [];

  const expand = options?.expand === true;
  const normalizedLimit = Math.max(1, Math.min(limit, expand ? EXPAND_MAX_LIMIT : 8));
  const sessionToken = registerAutocompleteSession(resolveSessionToken(options));

  // Una sola ficha por texto, sin el límite ni la sesión. Güemes y guemes comparten caché.
  // Al devolver se recorta al límite pedido y se pone el token de esta sesión.
  const origin = expand ? normalizeNearOrigin(options?.near) : null;
  const nearKey = origin ? `::near:${origin.latitude.toFixed(3)},${origin.longitude.toFixed(3)}` : '';
  const skipSavedSearch = options?.skipSavedSearch === true;
  const cacheKey = `c2::${foldText(text)}${expand ? '::expand' : ''}${nearKey}`;
  const flightKey = skipSavedSearch ? `${cacheKey}::refresh` : cacheKey;
  const serve = async (list) => {
    const { items, filled } = await attachCachedCoordinates(list);
    if (filled && placesBudget?.saveSearch && !skipSavedSearch) {
      const stored = items.map(({ sessionToken: _token, ...rest }) => rest);
      await placesBudget.saveSearch(cacheKey, withExpansionMark(stored)).catch(() => {});
      setCached(autocompleteCache, cacheKey, stored, AUTOCOMPLETE_TTL_MS);
    }
    return preferSaltaCapitalFirst(items, text)
      .slice(0, normalizedLimit)
      .map((item) => ({ ...item, sessionToken }));
  };
  const cached = skipSavedSearch ? null : getCached(autocompleteCache, cacheKey);
  if (cached) return serve(cached);
  if (inFlightAutocomplete.has(flightKey)) {
    return serve(await inFlightAutocomplete.get(flightKey));
  }

  const requestPromise = (async () => {
    if (!skipSavedSearch && placesBudget?.getSearch) {
      const saved = await placesBudget.getSearch(cacheKey).catch(() => null);
      if (Array.isArray(saved) && saved.length) {
        const savedList = saved.map(omitUnusablePin);
        const checked = expansionWasChecked(savedList);
        const base = withoutExpansionMark(savedList);
        const clean = checked
          ? base
          : await withExpandedStreet(text, base, sessionToken);
        setCached(autocompleteCache, cacheKey, clean, AUTOCOMPLETE_TTL_MS);
        if (!checked && placesBudget?.saveSearch) {
          await placesBudget.saveSearch(cacheKey, withExpansionMark(clean)).catch(() => {});
        }
        return clean;
      }
    }
    const known = !options?.skipKnownPlaces && placesBudget?.findPlaces
      ? await placesBudget.findPlaces(text, normalizedLimit).catch(() => [])
      : [];
    const answered = !expand ? cachedPlacesAnswerQuery(known, text) : null;
    if (answered) return answered.map(omitUnusablePin);
    const suggestions = await placesAutocompleteRequest(
      text,
      sessionToken,
      restrictionForQuery(text),
      PLACES_TIMEOUT_MS,
      origin,
    );
    const mapped = suggestions
      .map((item) => mapAutocompletePrediction(item?.placePrediction, sessionToken, text))
      .filter(Boolean)
      .filter((item) => !isOutsideSaltaCapitalSubtitle(item.subtitle, text));
    const ordered = expand && origin ? orderByDistance(mapped) : mapped;
    let named = ordered.map(({ _score, ...rest }) => rest);
    let googleReturned = suggestions.length > 0;
    if (
      !queryNamesCoveredLocality(text)
      && !named.some((item) => !isOutsideSaltaCapitalSuggestion(item, text))
    ) {
      const retry = await placesAutocompleteRequest(
        `${text}, Salta Capital`,
        sessionToken,
        SALTA_CAPITAL_RESTRICTION,
        PLACES_TIMEOUT_MS,
      );
      const retried = retry
        .map((item) => mapAutocompletePrediction(item?.placePrediction, sessionToken, text))
        .filter(Boolean);
      if (retried.some((item) => !isOutsideSaltaCapitalSuggestion(item, text))) {
        named = retried.map(({ _score, ...rest }) => rest);
        googleReturned = true;
      }
    }
    const crossing = parseStreetIntersection(text);
    if (crossing) {
      const hits = named.filter((item) => intersectionHitMatches(item, crossing.street1, crossing.street2));
      if (hits.length) named = hits;
    }
    named = await withExpandedStreet(text, named, sessionToken);
    if (named.length) googleReturned = true;
    if (!googleReturned) {
      return (known || []).slice(0, normalizedLimit).map(omitUnusablePin);
    }
    const snapshot = named.map((item) => {
      const { sessionToken: _token, ...rest } = item;
      return omitUnusablePin(rest);
    });
    setCached(autocompleteCache, cacheKey, snapshot, AUTOCOMPLETE_TTL_MS);
    if (placesBudget?.saveSearch) {
      await placesBudget.saveSearch(cacheKey, withExpansionMark(snapshot)).catch(() => {});
    }
    return snapshot;
  })();

  inFlightAutocomplete.set(flightKey, requestPromise);
  try {
    return serve(await requestPromise);
  } finally {
    inFlightAutocomplete.delete(flightKey);
  }
}

const GENERIC_PLACE_WORDS = new Set([
  'escuela', 'colegio', 'shopping', 'shoping', 'shoppings', 'hospital',
  'farmacia', 'supermercado', 'banco', 'hotel', 'club', 'instituto', 'universidad',
]);

/** Lugares ya guardados que cubren el nombre pedido, con coordenadas. Una palabra suelta no alcanza. */
function cachedPlacesAnswerQuery(places, query) {
  const number = pickPrimaryHouseNumber(query);
  const tokens = placeQueryTokens(query);
  const specific = tokens.filter((token) => !GENERIC_PLACE_WORDS.has(token) && !/^\d+$/.test(token));
  if (!specific.length) return null;
  const exact = (places || []).filter((item) => {
    if (!hasUsableGeoPoint(item?.lat, item?.lng)) return false;
    const blob = `${item.title || ''} ${item.subtitle || ''} ${item.formattedAddress || ''} ${item.address || ''}`;
    if (!cachedPoiMatches(blob, query)) return false;
    return number == null || pickPrimaryHouseNumber(blob) === number;
  });
  return exact.length ? exact : null;
}

const searchPoiSalta = autocompleteAddressSalta;

async function hydrateOnePlace(item, sessionToken) {
  if (hasUsableGeoPoint(item?.lat, item?.lng)) return item;
  const rawId = String(item?.placeId || '').replace(/^google:/, '').trim();
  if (!rawId) return item;

  let details = null;
  if (placesBudget?.lookupPlace) {
    details = await placesBudget.lookupPlace(item.placeId).catch(() => null);
  }
  if (!details) {
    try {
      details = await fetchPlaceDetailsEssentials(rawId, {
        sessionToken,
        title: item.title,
        subtitle: item.subtitle,
        formattedAddress: item.formattedAddress || item.address,
      });
    } catch {
      details = null;
    }
  }
  if (!details || !hasUsableGeoPoint(details.lat, details.lng)) return item;
  return {
    ...item,
    lat: details.lat,
    lng: details.lng,
    formattedAddress: details.formattedAddress || item.formattedAddress,
    address: details.formattedAddress || item.address,
    title: details.title || item.title,
    subtitle: details.subtitle || item.subtitle,
    types: details.types?.length ? details.types : item.types,
  };
}

/** Autocomplete no trae coordenadas. Cada lugar se completa en paralelo y se guarda. */
async function hydrateAutocompletePlaces(items, sessionToken) {
  return Promise.all(items.map((item, index) => (
    hydrateOnePlace(item, index === 0 ? sessionToken : undefined)
  )));
}

function mapPlaceDetailsEssentials(data, fallback = {}) {
  const id = String(data?.id || '').trim();
  const lat = Number(data?.location?.latitude);
  const lng = Number(data?.location?.longitude);
  const formattedAddress = String(data?.formattedAddress || '').trim();
  const types = Array.isArray(data?.types) ? data.types : [];

  if (!id || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new Error('Google Places no devolvió ubicación válida');
  }

  const parsed = parseFormattedAddressParts(formattedAddress);
  const title = String(fallback.title || parsed.title || '').trim();
  const subtitle = String(fallback.subtitle || parsed.subtitle || '').trim();

  return {
    placeId: `google:${id}`,
    lat,
    lng,
    formattedAddress: formattedAddress || fallback.formattedAddress || title,
    title,
    subtitle,
    types,
  };
}

/**
 * SKU: Place Details Essentials — coords + dirección desde Google (1 request por placeId, cacheado).
 */
async function fetchPlaceDetailsEssentials(rawPlaceId, options = {}) {
  const placeId = String(rawPlaceId || '').replace(/^google:/, '').trim();
  if (!placeId || !isGoogleConfigured()) {
    throw new Error('GOOGLE_MAPS_API_KEY no configurada');
  }

  assertPlaceDetailsEssentialsMask(PLACE_DETAILS_ESSENTIALS_MASK);

  const sessionToken = String(options?.sessionToken || '').trim();
  const cached = getCached(placeDetailsCache, placeId);
  if (cached) {
    if (sessionToken) completeSession(sessionToken);
    return cached;
  }

  const cacheKey = placeId;
  if (inFlightPlaceDetails.has(cacheKey)) return inFlightPlaceDetails.get(cacheKey);

  const fallback = {
    title: options?.title,
    subtitle: options?.subtitle,
    formattedAddress: options?.formattedAddress,
  };

  const requestPromise = (async () => {
    const key = readGoogleApiKey();
    const query = sessionToken
      ? `?sessionToken=${encodeURIComponent(sessionToken)}`
      : '';
    const url = `${PLACES_NEW_BASE}/places/${encodeURIComponent(placeId)}${query}`;
    assertAllowedUrl(url);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), PLACES_TIMEOUT_MS) : null;

    if (!await notePlacesCall()) {
      throw new Error('Google Places no configurado');
    }

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': PLACE_DETAILS_ESSENTIALS_MASK,
        },
        signal: controller?.signal,
      });

      if (response.status === 404) {
        const missing = new Error('PLACE_NOT_FOUND');
        missing.code = 'PLACE_NOT_FOUND';
        throw missing;
      }
      if (!response.ok) {
        throw new Error('No se pudo obtener el lugar en Google Places');
      }

      const data = await response.json();
      const mapped = mapPlaceDetailsEssentials(data, {
        ...fallback,
        ...lookupPlaceLabel(placeId),
      });

      if (sessionToken) completeSession(sessionToken);

      setCached(placeDetailsCache, placeId, mapped, PLACE_DETAILS_CACHE_TTL_MS);
      return mapped;
    } catch (err) {
      if (err?.code === 'PLACE_NOT_FOUND' || err?.message?.includes('Google Places')) throw err;
      throw new Error('No se pudo obtener el lugar en Google Places');
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();

  inFlightPlaceDetails.set(cacheKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    inFlightPlaceDetails.delete(cacheKey);
  }
}

function buildGoogleMapsSubtitle(item) {
  return cleanAutocompleteSubtitle(item?.subtitle || item?.shortAddress || '');
}

/**
 * SKU: Place Details Essentials (IDs Only) — verifica que un placeId sigue siendo
 * válido en Google sin pagar el SKU completo.
 * Devuelve el placeId canónico o null si no existe.
 */
async function fetchPlaceIdOnly(rawPlaceId) {
  const placeId = String(rawPlaceId || '').replace(/^google:/, '').trim();
  if (!placeId || !isGoogleConfigured()) return null;

  assertPlaceDetailsIdsOnlyMask(PLACE_DETAILS_IDS_ONLY_MASK);

  const inFlightKey = `ids-only:${placeId}`;
  if (inFlightPlaceDetails.has(inFlightKey)) return inFlightPlaceDetails.get(inFlightKey);

  const requestPromise = (async () => {
    const key = readGoogleApiKey();
    const url = `${PLACES_NEW_BASE}/places/${encodeURIComponent(placeId)}`;
    assertAllowedUrl(url);

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), PLACES_TIMEOUT_MS) : null;

    if (!await notePlacesCall()) return null;

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': PLACE_DETAILS_IDS_ONLY_MASK,
        },
        signal: controller?.signal,
      });

      if (!response.ok) return null;
      const data = await response.json();
      const canonical = String(data?.id || '').trim();
      return canonical ? `google:${canonical}` : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();

  inFlightPlaceDetails.set(inFlightKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    inFlightPlaceDetails.delete(inFlightKey);
  }
}

function resolveFormattedAddress(rawPlaceId, options = {}) {
  const explicit = String(options?.formattedAddress || '').trim();
  if (explicit) return explicit;

  const cached = lookupPlaceLabel(rawPlaceId);
  if (cached?.address) return cached.address;

  const title = String(options?.title || '').trim();
  const subtitle = String(options?.subtitle || '').trim();
  if (title && subtitle) return `${title}, ${subtitle}`;
  return title || '';
}

let persistentCacheProvider = null;

/** Guarda el punto ya resuelto para que la próxima búsqueda igual no llame a Google. */
async function rememberGoogleResolution(queries, place) {
  if (!placesBudget?.saveSearch) return;
  const lat = Number(place?.lat);
  const lng = Number(place?.lng);
  const placeId = String(place?.placeId || '').trim();
  if (!placeId.startsWith('google:') || !hasUsableGeoPoint(lat, lng)) return;
  const suggestion = {
    placeId,
    title: place.title || '',
    subtitle: place.subtitle || '',
    address: place.formattedAddress || '',
    formattedAddress: place.formattedAddress || '',
    lat,
    lng,
    types: Array.isArray(place.types) ? place.types : [],
  };
  const keys = [...new Set(
    (Array.isArray(queries) ? queries : [queries])
      .map((item) => foldText(item))
      .filter((item) => item.length >= 3),
  )];
  if (persistentCacheProvider?.upsert) {
    await persistentCacheProvider.upsert({
      placeId,
      formattedAddress: suggestion.formattedAddress,
      title: suggestion.title,
      subtitle: suggestion.subtitle,
      lat,
      lng,
      types: suggestion.types,
    }).catch(() => {});
  }
  if (!placesBudget.getSearch) {
    await Promise.all(keys.map((key) => (
      placesBudget.saveSearch(`c2::${key}`, withExpansionMark([suggestion])).catch(() => {})
    )));
    return;
  }
  await Promise.all(keys.map(async (key) => {
    const cacheKey = `c2::${key}`;
    const existing = await placesBudget.getSearch(cacheKey).catch(() => null);
    const base = Array.isArray(existing) ? withoutExpansionMark(existing) : [];
    const index = base.findIndex((item) => item?.placeId === placeId);
    const next = base.slice();
    if (index < 0) next.unshift(suggestion);
    else next[index] = { ...next[index], ...suggestion };
    await placesBudget.saveSearch(cacheKey, withExpansionMark(next)).catch(() => {});
  }));
}

/**
 * Registra caché persistente (p. ej. Supabase google_place_details_cache).
 * Se consulta antes de Place Details Essentials para ahorrar llamadas a Google.
 */
function setGooglePlacePersistentCache(provider) {
  persistentCacheProvider = provider || null;
}

function buildGooglePlaceDetailsResult(details, options = {}, geocodeSource = null) {
  if (!isWithinServiceArea(details.lat, details.lng)) {
    throw new Error('La dirección queda fuera de la zona de cobertura');
  }

  const rawId = String(details?.placeId || '').replace(/^google:/, '').trim();
  const formattedAddress = details.formattedAddress
    || resolveFormattedAddress(rawId, options);

  return {
    lat: details.lat,
    lng: details.lng,
    formattedAddress,
    title: details.title || options?.title || null,
    subtitle: details.subtitle || options?.subtitle || null,
    placeId: details.placeId || (rawId ? `google:${rawId}` : null),
    types: details.types || [],
    geocodeSource,
  };
}

/**
 * Obtiene coordenadas y dirección vía caché Supabase + Place Details Essentials.
 */
async function getGooglePlaceDetails(placeId, options = {}) {
  const rawId = String(placeId || '').replace(/^google:/, '').trim();
  if (!rawId) throw new Error('place_id de Google inválido');
  if (!isGoogleConfigured()) throw new Error('GOOGLE_MAPS_API_KEY no configurada');

  const normalizedPlaceId = `google:${rawId}`;
  const sessionToken = String(options?.sessionToken || '').trim();

  if (persistentCacheProvider?.get) {
    try {
      const cached = await persistentCacheProvider.get(normalizedPlaceId);
      if (cached) {
        if (sessionToken) completeSession(sessionToken);
        return buildGooglePlaceDetailsResult(cached, options, 'supabase_cache');
      }
    } catch {
      // La caché es opcional; continuar con Place Details Essentials.
    }
  }

  const details = await fetchPlaceDetailsEssentials(rawId, {
    sessionToken: options?.sessionToken,
    title: options?.title,
    subtitle: options?.subtitle,
    formattedAddress: resolveFormattedAddress(rawId, options),
  });

  if (persistentCacheProvider?.upsert) {
    try {
      await persistentCacheProvider.upsert({
        placeId: normalizedPlaceId,
        formattedAddress: details.formattedAddress || resolveFormattedAddress(rawId, options),
        lat: details.lat,
        lng: details.lng,
        title: details.title || options?.title || null,
        subtitle: details.subtitle || options?.subtitle || null,
        types: details.types || [],
      });
    } catch {
      // La caché es opcional; no bloquear la respuesta.
    }
  }

  return buildGooglePlaceDetailsResult(details, options, 'google_place_details_essentials');
}

async function geocodeAddressGoogle() {
  throw new Error(
    'Geocodificar por texto requiere elegir una sugerencia (placeId). '
    + 'Usá Autocomplete para buscar y Place Details Essentials para coords.',
  );
}

module.exports = {
  autocompleteAddressSalta,
  mergeGoogleFirst,
  searchPoiSalta,
  getGooglePlaceDetails,
  rememberGoogleResolution,
  fetchPlaceDetailsEssentials,
  fetchPlaceIdOnly,
  geocodeAddressGoogle,
  setGooglePlacePersistentCache,
  setPlacesBudget,
  isGooglePlaceId,
  isGoogleConfigured,
  buildGoogleMapsSubtitle,
  createSessionToken,
  registerAutocompleteSession,
  completeSession,
  lookupPlaceLabel,
  fixCommonPoiTypos,
  PLACE_DETAILS_ESSENTIALS_MASK,
  PLACE_DETAILS_IDS_ONLY_MASK,
};

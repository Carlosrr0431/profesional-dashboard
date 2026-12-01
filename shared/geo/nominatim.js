const {
  NOMINATIM_BASE_URL,
  NOMINATIM_USER_AGENT,
  NOMINATIM_SELF_HOSTED,
  GOOGLE_POI_AUTOCOMPLETE_ENABLED,
  SALTA_COUNTRY,
  namedLocalityIsOutsideCapital,
  georefLocalityName,
  viewboxForQuery,
  coordsAllowedForQuery,
  isWithinSaltaCapital,
} = require('./mapConfig');

const {
  buildAddressSearchQueries,
  getCatalogAddressVariants,
  scoreCandidateAgainstQuery,
  formatAddressSuggestion,
  formatNominatimDisplayLabel,
  formatNominatimLabelForQuery,
  applyQueryHouseNumberToLabel,
  parseStreetHouseFromQuery,
  pickPrimaryHouseNumber,
  isParcelAddress,
  parcelPlaceAgrees,
  parcelHitScore,
  parcelLookupText,
  sameNumberedStreet,
  expandAbbreviatedStreetQueries,
  ensureStreetCatalog,
  searchStreetCatalog,
  catalogStreetForShortQuery,
  abbreviatedStreetMatches,
  applyStreetNameExpansions,
  isVagueLocalityAddress,
} = require('../salta-address');
const { findPinnedAddresses, findPinnedAddress, pinnedAddressSuggestion, pinnedAddressById } = require('../pinned-addresses');

const {
  resolveSaltaKnownPoi,
  getKnownPoiSearchQueries,
  getKnownPoiPollSeeds,
  looksLikeSaltaKnownPoi,
  buildPoiAutocompleteQueries,
  normalizePoiText,
} = require('../salta-known-pois');
const { searchGeorefAddress, lookupGeorefHouseNumbers, resolveGeorefPlaceId, fetchGeorefCalles, projectMissingGeorefHeight, unmappedCadastreStreet } = require('./georef');
const { streetNameAgrees } = require('./placesBudget');
const { placeQueryFromMapLink } = require('../savedAddressMatch');
const { fuzzySearch: tomtomFuzzySearch, reverseGeocodeCoords: tomtomReverseGeocode } = require('./tomtomClient');

const PUBLIC_NOMINATIM_BASE_URL = 'https://nominatim.openstreetmap.org';
const {
  searchPoiSalta: googleSearchPoi,
  getGooglePlaceDetails,
  rememberGoogleResolution,
  isGooglePlaceId,
  isGoogleConfigured,
} = require('./googlePlaces');

// Fallback a TomTom — solo cuando ni Nominatim ni Google Places encontraron
// suficientes resultados para una búsqueda de lugar/comercio sin número de calle.
async function searchTomTomPoiFallback(query, limit = 6) {
  const text = String(query || '').trim();
  if (!text) return [];

  const variants = [
    /salta/i.test(text) ? text : `${text}, Salta`,
    text,
  ].filter((v, i, arr) => arr.indexOf(v) === i);

  const merged = [];
  const seen = new Set();

  for (const variant of variants) {
    try {
      const hits = await tomtomFuzzySearch(variant, { limit, idxSet: 'POI,PAD,Addr,Str' });
      for (const hit of hits) {
        const key = hit.placeId || `${hit.lat.toFixed(5)},${hit.lng.toFixed(5)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push({ ...hit, osmType: hit.osmType === 'poi' ? 'poi' : hit.osmType });
      }
    } catch {
      // TomTom no disponible o sin clave → ignorar silenciosamente
    }
  }

  return merged;
}

const REQUEST_MIN_INTERVAL_MS = NOMINATIM_SELF_HOSTED ? 0 : 1100;
const NOMINATIM_TIMEOUT_MS = 12000;
const MAX_AUTOCOMPLETE_VARIANTS = 4;
const PARALLEL_BATCH = NOMINATIM_SELF_HOSTED ? 2 : 1;
const MIN_AUTOCOMPLETE_SCORE = 0.12;
const GEOREF_AUTOCOMPLETE_BONUS = 0.92;
const VAGUE_OSM_TYPES = new Set(['administrative', 'state', 'country', 'postcode']);
const OSM_POI_CLASSES = new Set([
  'amenity', 'shop', 'tourism', 'leisure', 'office', 'craft', 'healthcare', 'historic',
]);

let lastRequestAt = 0;
let requestChain = Promise.resolve();
let publicNominatimUntil = 0;

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function suggestionsFromKnownPoiSeeds(knownPoi, query) {
  return getKnownPoiPollSeeds(knownPoi, query)
    .filter((seed) => Number.isFinite(Number(seed.lat)) && Number.isFinite(Number(seed.lng)))
    .map((seed) => ({
      lat: Number(seed.lat),
      lng: Number(seed.lng),
      placeId: `poi:${knownPoi.id}:${normalizePoiText(seed.title)}:${normalizePoiText(seed.subtitle)}`,
      poiName: seed.title,
      osmClass: 'amenity',
      osmType: 'poi',
      formattedAddress: [seed.title, seed.subtitle, 'Salta'].filter(Boolean).join(', '),
      address: { city: 'Salta', road: seed.subtitle || '' },
    }));
}

function shouldSearchOsmPoi(query) {
  const text = String(query || '').trim();
  if (!text) return false;
  if (pickPrimaryHouseNumber(text) != null) return false;
  if (resolveSaltaKnownPoi(text) || looksLikeSaltaKnownPoi(text)) return true;

  ensureStreetCatalog();
  if (getCatalogAddressVariants(text, 1).length > 0) return false;

  return true;
}

function buildSearchQuery(address) {
  const text = String(address || '').trim();
  if (!text) return '';
  if (/salta/i.test(text)) return text;
  return `${text}, Salta, Argentina`;
}


function parseCoordinate(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function mapNominatimResult(item) {
  const lat = parseCoordinate(item?.lat);
  const lng = parseCoordinate(item?.lon);
  if (lat === null || lng === null) return null;

  const osmClass = String(item.class || item.category || '');
  const poiName = OSM_POI_CLASSES.has(osmClass)
    ? String(item.name || '').trim()
    : '';

  return {
    lat,
    lng,
    formattedAddress: String(item.display_name || '').trim(),
    placeId: item.place_id != null ? String(item.place_id) : null,
    importance: Number(item.importance) || 0,
    osmClass,
    osmType: String(item.type || ''),
    address: item.address || {},
    poiName: poiName || undefined,
  };
}

function scoreNominatimResult(result, query = '') {
  if (!result) return Number.NEGATIVE_INFINITY;

  let score = (Number(result.importance) || 0) * 40;
  const name = String(result.formattedAddress || '').toLowerCase();
  const q = String(query || '').toLowerCase();
  const addr = result.address || {};

  if (addr.house_number) score += 18;
  if (addr.road) score += 12;
  if (result.osmClass === 'building') score += 14;
  if (result.osmClass === 'amenity' || result.osmClass === 'shop') score += 10;
  if (result.osmType === 'house' || result.osmType === 'residential') score += 8;
  if (name.includes('salta')) score += 10;
  if (name.includes('argentina')) score += 4;
  if (/\d/.test(q) && !addr.house_number) score -= 8;
  if (VAGUE_OSM_TYPES.has(result.osmType)) score -= 25;

  return score;
}

function scoreCombinedCandidate(item, query) {
  const label = formatNominatimLabelForQuery(item, query);
  const semanticRaw = scoreCandidateAgainstQuery(item.formattedAddress, query);
  const semanticLabel = scoreCandidateAgainstQuery(label.full, query);
  const nominatim = scoreNominatimResult(item, query) / 100;
  return Math.max(semanticRaw, semanticLabel) + nominatim * 0.2;
}

function sortNominatimResults(results, query) {
  return [...results]
    .map((item) => ({ item, score: scoreCombinedCandidate(item, query) }))
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

function nominatimHeaders() {
  return {
    Accept: 'application/json',
    'User-Agent': NOMINATIM_USER_AGENT,
  };
}

async function fetchNominatim(base, path, qs, signal) {
  return fetch(`${base}${path}?${qs}`, {
    headers: nominatimHeaders(),
    signal,
  });
}

async function nominatimFetch(path, params = {}) {
  requestChain = requestChain.then(async () => {
    const usePublic = path === '/search' && Date.now() < publicNominatimUntil;
    const minGap = usePublic ? 1100 : REQUEST_MIN_INTERVAL_MS;
    const elapsed = Date.now() - lastRequestAt;
    if (elapsed < minGap) {
      await sleep(minGap - elapsed);
    }

    const qs = new URLSearchParams({
      format: 'jsonv2',
      'accept-language': 'es',
      ...params,
    }).toString();

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS)
      : null;

    try {
      let response = await fetchNominatim(
        usePublic ? PUBLIC_NOMINATIM_BASE_URL : NOMINATIM_BASE_URL,
        path,
        qs,
        controller?.signal,
      );
      lastRequestAt = Date.now();

      if (!response.ok && !usePublic && path === '/search') {
        publicNominatimUntil = Date.now() + 2 * 60 * 1000;
        const since = Date.now() - lastRequestAt;
        if (since < 1100) await sleep(1100 - since);
        response = await fetchNominatim(PUBLIC_NOMINATIM_BASE_URL, path, qs, controller?.signal);
        lastRequestAt = Date.now();
      }

      if (!response.ok) {
        throw new Error(`Nominatim HTTP ${response.status}`);
      }

      return response.json();
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  return requestChain;
}

async function fetchSearchResults(params) {
  const data = await nominatimFetch('/search', {
    addressdetails: '1',
    countrycodes: SALTA_COUNTRY,
    ...params,
  });

  return (Array.isArray(data) ? data : [])
    .map(mapNominatimResult)
    .filter(Boolean);
}

async function searchNominatimVariant(query, limit = 8) {
  try {
    const viewbox = viewboxForQuery(query);
    const bounded = await fetchSearchResults({
      q: buildSearchQuery(query),
      limit: String(Math.max(1, Math.min(limit, 10))),
      viewbox,
      bounded: '1',
    });

    if (bounded.length >= 2 && !namedLocalityIsOutsideCapital(query)) return bounded;

    const relaxed = await fetchSearchResults({
      q: buildSearchQuery(query),
      limit: String(Math.max(1, Math.min(limit, 10))),
      viewbox,
      bounded: '0',
    });

    const seen = new Set();
    const merged = [];
    for (const item of [...bounded, ...relaxed]) {
      const key = item.placeId || `${item.lat},${item.lng}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged;
  } catch {
    return [];
  }
}

async function searchNominatimPoi(query, limit = 8) {
  const text = String(query || '').trim();
  if (!text) return [];

  const searchQueries = buildPoiAutocompleteQueries(text).slice(0, 2);
  const merged = [];
  const seen = new Set();

  for (const q of searchQueries) {
    try {
      const hits = await searchNominatimVariant(q, limit);
      for (const hit of hits) {
        const key = hit.placeId || `${hit.lat.toFixed(5)},${hit.lng.toFixed(5)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push({
          ...hit,
          osmType: OSM_POI_CLASSES.has(hit.osmClass) ? 'poi' : hit.osmType,
        });
      }
      if (merged.length >= limit) return merged;
    } catch {
      // ignorar query fallida
    }
  }

  return merged;
}

async function searchStructuredAddress(query) {
  const { street, houseNumber } = parseStreetHouseFromQuery(query);
  if (!street || street.length < 3) return [];

  const streetAttempts = houseNumber
    ? [`${houseNumber} ${street}`, `${street} ${houseNumber}`]
    : [street];

  const merged = [];
  const seen = new Set();

  for (const streetParam of streetAttempts) {
    try {
      const hits = await fetchSearchResults({
        street: streetParam,
        city: georefLocalityName(query) || 'Salta',
        state: 'Salta',
        country: 'Argentina',
        limit: '8',
        viewbox: viewboxForQuery(query),
        bounded: '1',
      });
      for (const hit of hits) {
        const key = hit.placeId || `${hit.lat},${hit.lng}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(hit);
      }
    } catch {
      // intentar siguiente formato
    }
  }

  return merged;
}

async function geocodeCatalogCandidates(query) {
  ensureStreetCatalog();
  const variants = getCatalogAddressVariants(query, 8);
  if (variants.length <= 1) return [];

  const results = [];
  const seen = new Set();

  for (const variant of variants.slice(0, 6)) {
    try {
      const hits = await searchNominatimVariant(variant, 2);
      for (const hit of hits) {
        const key = hit.placeId || `${hit.lat},${hit.lng}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push(hit);
      }
    } catch {
      // ignorar variante fallida
    }
  }

  return results;
}

async function runVariantsInBatches(variants, limit) {
  const merged = [];
  const seen = new Set();

  for (let i = 0; i < variants.length; i += PARALLEL_BATCH) {
    const batch = variants.slice(i, i + PARALLEL_BATCH);
    const batchResults = await Promise.all(
      batch.map((variant) => searchNominatimVariant(variant, limit).catch(() => [])),
    );

    for (const results of batchResults) {
      for (const item of results) {
        const key = item.placeId || `${item.lat},${item.lng}`;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
  }

  return merged;
}

function formatShortAddress(displayName) {
  const label = formatNominatimDisplayLabel({ formattedAddress: displayName, address: {} });
  if (label.full) return label.full;
  const { title, subtitle } = formatAddressSuggestion(displayName);
  if (title && subtitle) return `${title}, ${subtitle}`;
  return title || displayName || '';
}

function toAutocompleteSuggestion(item, query, bonusScore = 0, titleOverride = null) {
  const label = formatNominatimLabelForQuery(item, query);
  const score = scoreCombinedCandidate(item, query) + bonusScore;
  const poiTitle = String(item.poiName || '').trim();
  const title = titleOverride || poiTitle || label.title;

  // Cuando hay un POI, la calle queda en label.title (que sería sobreescrito por poiTitle).
  // La incluimos en el subtítulo para no perder esa información, igual que Google Maps.
  // Ejemplo: poiTitle="Shopping Salta", label.title="Ruta Nac. 50", label.subtitle="Bº El Pilar, Salta"
  // → subtitle = "Ruta Nac. 50, Bº El Pilar, Salta"
  const subtitleText = String(label.subtitle || '').trim();
  const titleText = String(label.title || '').trim();
  const subtitleStartsWithTitle = Boolean(
    subtitleText
    && titleText
    && subtitleText.toLowerCase().startsWith(titleText.toLowerCase()),
  );
  const enrichedSubtitle = (poiTitle && titleText && titleText !== poiTitle)
    ? (subtitleStartsWithTitle ? subtitleText : [titleText, subtitleText].filter(Boolean).join(', '))
    : subtitleText;

  const address = titleOverride
    ? (enrichedSubtitle ? `${titleOverride}, ${enrichedSubtitle}` : titleOverride)
    : (poiTitle && enrichedSubtitle
      ? `${poiTitle}, ${enrichedSubtitle}`
      : (label.full || item.formattedAddress));
  return {
    address,
    placeId: item.placeId,
    lat: item.lat,
    lng: item.lng,
    title,
    subtitle: enrichedSubtitle,
    sessionToken: item.sessionToken || null,
    score,
    ...(item.byDistance ? { distanceMeters: item.distanceMeters, byDistance: true } : {}),
  };
}

/**
 * Punto de Google para una calle con altura. La caché de Places responde sola;
 * si no está, una sesión de Autocomplete y como máximo un Place Details Essentials.
 */
/**
 * Google es el punto exacto. Georef casi siempre coincide (mediana 23 m, el 91 % a menos de 100 m)
 * pero en avenidas largas como Independencia se corre 240–360 m. Un punto de Google más lejos que
 * esto del padrón oficial no es "otra cuadra": cayó en otra calle (Leguizamón 600 a 2,5 km), y manda el padrón.
 */
const OFF_STREET_HOUSE_METERS = 700;

/** Si Google o Nominatim devuelven solo el CP, se conserva la calle que escribió el operador. */
function concreteAddress(query, formatted) {
  const clean = String(formatted || '').trim();
  if (clean && !isVagueLocalityAddress(clean)) return clean;
  const [catalog] = getCatalogAddressVariants(query, 1);
  if (catalog && !isVagueLocalityAddress(catalog)) return catalog;
  const typed = String(query || '').trim();
  if (typed && !isVagueLocalityAddress(typed)) return typed;
  return '';
}

function officialHouseSuggestion(query, official) {
  const label = formatNominatimLabelForQuery(official, query);
  return {
    lat: Number(official.lat),
    lng: Number(official.lng),
    formattedAddress: concreteAddress(query, label.full || official.formattedAddress),
    placeId: official.placeId || null,
    title: label.title || null,
    subtitle: label.subtitle || null,
    geocodeSource: 'georef',
  };
}

/** Punto oficial de la altura, solo si el punto dado cayó lejos de él (otra calle). */
async function officialPointWhenOffStreet(query, point) {
  if (!point || pickPrimaryHouseNumber(query) == null) return null;
  const official = await findOfficialHouseNumber(query, point).catch(() => null);
  if (!official || !Number.isFinite(Number(official.lat)) || !Number.isFinite(Number(official.lng))) {
    return null;
  }
  return metersBetween(point, official) > OFF_STREET_HOUSE_METERS ? official : null;
}

async function keepHousePointOnOfficialStreet(query, point) {
  const official = await officialPointWhenOffStreet(query, point);
  return official ? officialHouseSuggestion(query, official) : point;
}

async function lookupGoogleHousePoint(query, options = {}) {
  const text = String(query || '').trim();
  if (pickPrimaryHouseNumber(text) == null || !isGoogleConfigured()) return null;
  if (findPinnedAddress(text)) return null;
  const googleHouse = await geocodeAddressGoogleGap(text, options);
  if (!googleHouse || !Number.isFinite(Number(googleHouse.lat)) || !Number.isFinite(Number(googleHouse.lng))) {
    return null;
  }
  return keepHousePointOnOfficialStreet(text, {
    lat: Number(googleHouse.lat),
    lng: Number(googleHouse.lng),
    formattedAddress: googleHouse.formattedAddress,
    placeId: googleHouse.placeId || null,
    title: googleHouse.title || null,
    subtitle: googleHouse.subtitle || null,
    geocodeSource: googleHouse.geocodeSource || 'google_place_details_essentials',
  });
}

async function geocodeAddressGoogleViaAutocomplete(query, options = {}) {
  const { createSessionToken } = require('./googlePlaces');
  const sessionToken = options.sessionToken || createSessionToken();
  const suggestions = await autocompleteAddressSalta(query, 5, { sessionToken });

  for (const hit of suggestions) {
    if (Number.isFinite(hit?.lat) && Number.isFinite(hit?.lng)) {
      return {
        lat: hit.lat,
        lng: hit.lng,
        formattedAddress: hit.address,
        placeId: hit.placeId || null,
        geocodeSource: null,
      };
    }

    if (!isGooglePlaceId(hit?.placeId)) continue;

    try {
      const details = await getGooglePlaceDetails(hit.placeId, {
        sessionToken: hit.sessionToken || sessionToken,
        formattedAddress: hit.address,
        title: hit.title,
        subtitle: hit.subtitle,
      });
      return {
        lat: details.lat,
        lng: details.lng,
        formattedAddress: details.formattedAddress || hit.address,
        placeId: details.placeId || hit.placeId,
        geocodeSource: details.geocodeSource || 'google_place_details_essentials',
      };
    } catch {
      // Probar la siguiente sugerencia del autocomplete.
    }
  }

  throw new Error('No se encontró la dirección');
}

function googleGapLabel(hit, details) {
  const title = String(hit?.title || '').trim();
  const subtitle = String(hit?.subtitle || '').trim();
  const formatted = String(details?.formattedAddress || hit?.address || '').trim();
  const titleKey = title.toLowerCase().slice(0, 16);
  if (title && formatted && !formatted.toLowerCase().includes(titleKey)) {
    return subtitle ? `${title}, ${subtitle}` : title;
  }
  return formatted || (subtitle ? `${title}, ${subtitle}` : title);
}
async function geocodeAddressGoogleGap(query, options = {}) {
  if (!isGoogleConfigured()) return null;
  try {
    const { createSessionToken } = require('./googlePlaces');
    const sessionToken = options.sessionToken || createSessionToken();
    const parcelSource = options.parcelQuery || (isParcelAddress(query) ? query : '');
    const parcel = Boolean(parcelSource);
    const number = parcel ? null : pickPrimaryHouseNumber(query);
    const cacheQueries = [query, ...(options.cacheQueries || [])];
    const placeAgrees = (blob) => (parcel ? parcelPlaceAgrees(parcelSource, blob) : streetNameAgrees(query, blob));
    const resolveGap = async (suggestions) => {
      let detailsUsed = 0;
      for (const hit of suggestions) {
        if (!isGooglePlaceId(hit?.placeId)) continue;
        const hitBlob = `${hit.title || ''} ${hit.subtitle || ''} ${hit.address || ''} ${hit.formattedAddress || ''}`;
        const hitNumber = pickPrimaryHouseNumber(hitBlob);
        if (number != null && hitNumber !== number) continue;
        // Mismo número pero otra calle (Google trae "Manuela Gonzalez de Todd" para "Jose Maria Todd"):
        // se descarta antes de gastar un Place Details.
        if ((number != null || parcel) && !placeAgrees(hitBlob)) continue;
        const cachedLat = Number(hit.lat);
        const cachedLng = Number(hit.lng);
        if (Number.isFinite(cachedLat) && Number.isFinite(cachedLng)) {
          if (!coordsAllowedForQuery(cachedLat, cachedLng, query)) continue;
          return {
            lat: cachedLat,
            lng: cachedLng,
            formattedAddress: hit.formattedAddress || hit.address || googleGapLabel(hit, {}),
            placeId: hit.placeId,
            title: hit.title || null,
            subtitle: hit.subtitle || null,
            geocodeSource: 'cache',
          };
        }
        if (detailsUsed >= 2) break;
        detailsUsed += 1;
        let details;
        try {
          details = await getGooglePlaceDetails(hit.placeId, {
            sessionToken: hit.sessionToken || sessionToken,
            formattedAddress: hit.address,
            title: hit.title,
            subtitle: hit.subtitle,
          });
        } catch {
          continue;
        }
        if (!coordsAllowedForQuery(details.lat, details.lng, query)) continue;
        const detailAddress = String(details.formattedAddress || '').trim();
        const detailBlob = `${hit.title || ''} ${hit.address || ''} ${detailAddress}`;
        const detailNumber = pickPrimaryHouseNumber(detailAddress || detailBlob);
        if (number != null && detailNumber !== number) continue;
        if ((number != null || parcel) && !placeAgrees(detailAddress || detailBlob)) continue;
        const resolved = {
          lat: details.lat,
          lng: details.lng,
          formattedAddress: googleGapLabel(hit, details),
          placeId: details.placeId || hit.placeId,
          title: hit.title || details.title || null,
          subtitle: hit.subtitle || details.subtitle || null,
          types: details.types || [],
          geocodeSource: details.geocodeSource || 'google_place_details_essentials',
        };
        if (resolved.geocodeSource !== 'supabase_cache' && resolved.geocodeSource !== 'cache') {
          await rememberGoogleResolution(cacheQueries, resolved);
        }
        return resolved;
      }
      return null;
    };
    const rankParcel = (suggestions) => {
      if (!parcel) return suggestions;
      return (suggestions || [])
        .map((hit) => ({
          hit,
          score: parcelHitScore(`${hit?.title || ''} ${hit?.subtitle || ''} ${hit?.address || ''}`),
        }))
        .filter((item) => item.score >= 2)
        .sort((a, b) => b.score - a.score)
        .map((item) => item.hit);
    };
    const first = rankParcel(await googleSearchPoi(query, 5, { sessionToken }));
    const resolved = await resolveGap(first);
    if (resolved) return resolved;
    const fresh = rankParcel(await googleSearchPoi(query, 5, {
      sessionToken,
      skipSavedSearch: true,
      skipKnownPlaces: true,
    }));
    return resolveGap(fresh);
  } catch {
    return null;
  }
}

/** El padrón dice RECIO GOMEZ 649 pero no tiene punto. Google lo conoce como Recio 649. */
async function googlePinForCadastreStreet(query, options = {}) {
  const cadastre = await unmappedCadastreStreet(query).catch(() => null);
  if (!cadastre) return null;
  const { createSessionToken } = require('./googlePlaces');
  const sessionToken = options.sessionToken || createSessionToken();
  const lead = foldStreetText(cadastre.name).split(/\s+/).find((token) => token.length >= 4);
  if (!lead) return null;
  const suggestions = await googleSearchPoi(`${cadastre.name} ${cadastre.height}, Salta`, 5, { sessionToken });
  for (const hit of suggestions || []) {
    if (!isGooglePlaceId(hit?.placeId)) continue;
    const title = foldStreetText(hit.title);
    const blob = foldStreetText(`${hit.title || ''} ${hit.subtitle || ''} ${hit.address || ''}`);
    if (!title.includes(lead)) continue;
    if (!blob.includes(String(cadastre.height))) continue;
    try {
      const details = await getGooglePlaceDetails(hit.placeId, {
        sessionToken: hit.sessionToken || sessionToken,
        formattedAddress: hit.address,
        title: hit.title,
        subtitle: hit.subtitle,
      });
      if (!coordsAllowedForQuery(details.lat, details.lng, query)) continue;
      return {
        lat: details.lat,
        lng: details.lng,
        formattedAddress: googleGapLabel(hit, details),
        placeId: details.placeId || hit.placeId,
        title: hit.title || null,
        subtitle: hit.subtitle || null,
        geocodeSource: details.geocodeSource || 'google_place_details_essentials',
      };
    } catch {
      // Probar el siguiente resultado de esa calle.
    }
  }
  return null;
}

/** "Pte M T de Alvear" es "Marcelo T. de Alvear" en el mapa oficial. */
async function geocodeCatalogAlias(query) {
  const hits = searchStreetCatalog(query, 3);
  const street = hits[0];
  const surname = (street?.tokens || []).filter((token) => token.length >= 4).slice(-1)[0];
  if (!street || !surname) return null;
  const calles = await fetchGeorefCalles(surname, { max: 10 });
  const sameSurname = (left, right) => {
    const a = String(left || '');
    const b = String(right || '');
    if (!a || !b || a.length < 4 || b.length < 4) return false;
    if (a === b) return true;
    const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
    return longer.startsWith(shorter) && longer.length - shorter.length <= 1;
  };
  const lastName = (value) => {
    const parts = foldStreetText(value).split(/\s+/).filter((token) => token.length >= 4);
    return parts[parts.length - 1] || '';
  };
  const strict = (calles || []).find((item) => (
    abbreviatedStreetMatches(street.name, item?.nombre)
    || abbreviatedStreetMatches(street.fullLabel, item?.nombre)
  ));
  const similar = (calles || []).filter((item) => sameSurname(surname, lastName(item?.nombre)));
  const calle = strict || (similar.length === 1 ? similar[0] : null);
  if (!calle?.nombre) return null;
  const door = pickPrimaryHouseNumber(query);
  const start = Number(calle?.altura?.inicio?.izquierda || calle?.altura?.inicio?.derecha || 0);
  const height = door || (start > 0 ? start : 1);
  const located = await searchGeorefAddress(`${calle.nombre} ${height}`, 3);
  const named = (item) => abbreviatedStreetMatches(street.name, item?.address?.road || calle.nombre);
  let best = (located || []).find(named) || located?.[0];
  if (!best && start > 0 && start !== height) {
    const anchors = await searchGeorefAddress(`${calle.nombre} ${start}`, 2);
    best = (anchors || []).find(named) || anchors?.[0];
  }
  if (best && Number.isFinite(Number(best.lat)) && Number.isFinite(Number(best.lng))) {
    return {
      lat: Number(best.lat),
      lng: Number(best.lng),
      formattedAddress: concreteAddress(query, best.formattedAddress || `${calle.nombre} ${height}, Salta`),
      placeId: best.placeId || null,
      geocodeSource: 'georef',
    };
  }
  return geocodeAddressGoogleGap(`${calle.nombre} ${height}, Salta`, {}).catch(() => null);
}

function prepareLookupAddress(value) {
  const fromLink = placeQueryFromMapLink(value);
  const base = fromLink || String(value || '').trim();
  const catalogued = catalogStreetForShortQuery(base) || base;
  return applyStreetNameExpansions(catalogued);
}

async function geocodeAddress(address, options = {}) {
  const query = prepareLookupAddress(address);
  if (!query) throw new Error('Dirección vacía');

  const pinned = findPinnedAddress(query);
  if (pinned) {
    const suggestion = pinnedAddressSuggestion(pinned);
    return {
      lat: suggestion.lat,
      lng: suggestion.lng,
      formattedAddress: suggestion.formattedAddress,
      placeId: suggestion.placeId,
      title: suggestion.title,
      subtitle: suggestion.subtitle,
      geocodeSource: 'pinned',
    };
  }

  const googleHouse = await lookupGoogleHousePoint(query, options);
  if (googleHouse) {
    const formattedAddress = concreteAddress(query, googleHouse.formattedAddress);
    const vagueGoogle = isVagueLocalityAddress(googleHouse.formattedAddress || '');
    const snappedToStreet = googleHouse.geocodeSource === 'georef';
    if (formattedAddress && (!vagueGoogle || snappedToStreet)) {
      return { ...googleHouse, formattedAddress };
    }
  }

  if (GOOGLE_POI_AUTOCOMPLETE_ENABLED && isGoogleConfigured()) {
    const official = await findOfficialHouseNumber(query);
    if (official) {
      const label = formatNominatimLabelForQuery(official, query);
      return {
        lat: official.lat,
        lng: official.lng,
        formattedAddress: label.full || official.formattedAddress,
        placeId: official.placeId || null,
        geocodeSource: 'georef',
      };
    }
    return geocodeAddressGoogleViaAutocomplete(query, options);
  }

  const fromOwnMap = async () => {
    const [structuredHits, variantHits] = await Promise.all([
      searchStructuredAddress(query),
      runVariantsInBatches(buildAddressSearchQueries(query).slice(0, 6), 8),
    ]);
    const results = sortNominatimResults([...structuredHits, ...variantHits], query)
      .filter((hit) => coordsAllowedForQuery(hit.lat, hit.lng, query));
    if (!results.length) return null;
    const best = results[0];
    const label = formatNominatimLabelForQuery(best, query);
    const formattedAddress = concreteAddress(query, label.full || best.formattedAddress);
    if (!formattedAddress) return null;
    return {
      lat: best.lat,
      lng: best.lng,
      formattedAddress,
    };
  };

  const hasHouseNumber = pickPrimaryHouseNumber(query) != null;
  if (hasHouseNumber) {
    const { ranked, missingLabel } = await locatedOfficialHouseHits(query);
    const pack = { missingLabel };
    if (ranked.length > 0) {
      const best = pickOfficialHouseNumber(ranked);
      if (best) {
        const label = formatNominatimLabelForQuery(best, query);
        const formattedAddress = concreteAddress(query, label.full || best.formattedAddress);
        if (!formattedAddress) throw new Error('No se encontró la dirección');
        return {
          lat: best.lat,
          lng: best.lng,
          formattedAddress,
          placeId: best.placeId || null,
          geocodeSource: 'georef',
        };
      }
    }
    // El rótulo de Georef a veces es "San Martín / Ruta 9". Se busca el texto
    // del usuario, que sí nombra el pueblo, para no caer en la calle de Capital.
    const exact = await geocodeAddressGoogleGap(query, {
      ...options,
      cacheQueries: [query, pack.missingLabel].filter(Boolean),
    });
    if (exact) {
      const formattedAddress = concreteAddress(query, exact.formattedAddress);
      if (formattedAddress) return { ...exact, formattedAddress };
    }
    const projected = await projectMissingGeorefHeight(query).catch(() => null);
    if (projected && Number.isFinite(Number(projected.lat)) && Number.isFinite(Number(projected.lng))) {
      const formattedAddress = concreteAddress(query, projected.formattedAddress || query);
      if (formattedAddress) {
        return {
          lat: Number(projected.lat),
          lng: Number(projected.lng),
          formattedAddress,
          placeId: projected.placeId || null,
          geocodeSource: 'georef',
        };
      }
    }
    if (pack.missingLabel) {
      const streetPoint = await googlePinForCadastreStreet(query, options);
      if (streetPoint) {
        const formattedAddress = concreteAddress(query, streetPoint.formattedAddress || query);
        if (formattedAddress) return { ...streetPoint, formattedAddress };
      }
    }
    const alias = await geocodeCatalogAlias(query).catch(() => null);
    if (alias) return alias;
    if (!(pack.missingLabel && isGoogleConfigured())) {
      const local = await fromOwnMap();
      if (local) return local;
    }
    throw new Error('No se encontró la dirección');
  }

  const local = await fromOwnMap();
  if (local) return local;
  const lookupQuery = isParcelAddress(query)
    ? `Barrio ${parcelLookupText(query)}, Salta`
    : query;
  const googleGap = await geocodeAddressGoogleGap(lookupQuery, {
    ...options,
    parcelQuery: isParcelAddress(query) ? query : undefined,
  });
  if (googleGap) return googleGap;
  const alias = await geocodeCatalogAlias(query).catch(() => null);
  if (alias) return alias;

  throw new Error('No se encontró la dirección');
}

async function geocodeAddressMultiple(address, limit = 5) {
  const query = String(address || '').trim();
  if (!query) throw new Error('Dirección vacía');

  const suggestions = await autocompleteAddressSalta(query, Math.max(limit, 5));
  if (suggestions.length === 0) {
    throw new Error('No se encontró la dirección');
  }

  const results = [];
  for (const item of suggestions.slice(0, limit)) {
    if (Number.isFinite(item.lat) && Number.isFinite(item.lng)) {
      results.push({
        lat: item.lat,
        lng: item.lng,
        formattedAddress: item.address,
      });
      continue;
    }
    const details = await getPlaceDetails(item.placeId, {
      sessionToken: item.sessionToken,
      formattedAddress: item.address,
      title: item.title,
      subtitle: item.subtitle,
    });
    results.push({
      lat: details.lat,
      lng: details.lng,
      formattedAddress: details.formattedAddress || item.address,
    });
  }
  return results;
}

function isCoordinateLikeAddress(text) {
  return /^-?\d+\.\d{4,},\s*-?\d+\.\d{4,}$/.test(String(text || '').trim());
}

function labelFromMapped(mapped) {
  if (!mapped) return null;
  const label = formatNominatimDisplayLabel(mapped);
  const formatted = String(label.full || label.title || '').trim();
  if (!formatted || isCoordinateLikeAddress(formatted)) return null;
  return formatted;
}

function formatReverseGeocodeResult(data) {
  return labelFromMapped(mapNominatimResult(data));
}

const PIN_BLOCKED_OSM_TYPES = new Set([
  'administrative', 'state', 'country', 'postcode', 'suburb', 'neighbourhood',
  'quarter', 'city_district', 'locality', 'hamlet', 'village', 'town', 'city',
  'county', 'municipality', 'region', 'farmland', 'meadow', 'grass',
]);

/** Calle con altura, o un local, y a menos de 80 m del clic. Un barrio no alcanza. */
function reverseHitIsPrecise(hit, lat, lng) {
  if (!hit) return false;
  if (PIN_BLOCKED_OSM_TYPES.has(String(hit.osmType || ''))) return false;
  const label = labelFromMapped(hit) || '';
  if (/\b(barrio|bº|b°)\b/i.test(label)) return false;
  if (metersBetween({ lat: Number(lat), lng: Number(lng) }, hit) > 80) return false;
  const road = String(hit.address?.road || '').trim();
  const number = String(hit.address?.house_number || '').trim();
  if (String(hit.poiName || '').trim()) return true;
  return Boolean(road && number);
}

async function firstReverseHit(lat, lng) {
  try {
    const data = await nominatimFetch('/reverse', {
      lat: String(lat),
      lon: String(lng),
      addressdetails: '1',
      zoom: '18',
    });
    const mapped = mapNominatimResult(data);
    if (labelFromMapped(mapped)) return mapped;
  } catch {
    // continuar
  }

  try {
    const tomtomHit = await tomtomReverseGeocode(lat, lng);
    if (labelFromMapped(tomtomHit)) return tomtomHit;
  } catch {
    // continuar
  }

  try {
    const data = await publicNominatimReverseFetch(lat, lng);
    const mapped = mapNominatimResult(data);
    if (labelFromMapped(mapped)) return mapped;
  } catch {
    // continuar
  }

  return null;
}

async function publicNominatimReverseFetch(lat, lng) {
  const qs = new URLSearchParams({
    format: 'jsonv2',
    lat: String(lat),
    lon: String(lng),
    addressdetails: '1',
    zoom: '18',
    'accept-language': 'es',
  });

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS)
    : null;

  try {
    const elapsed = Date.now() - lastRequestAt;
    if (elapsed < REQUEST_MIN_INTERVAL_MS) {
      await sleep(REQUEST_MIN_INTERVAL_MS - elapsed);
    }

    const response = await fetch(`${PUBLIC_NOMINATIM_BASE_URL}/reverse?${qs.toString()}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': NOMINATIM_USER_AGENT,
      },
      signal: controller?.signal,
    });

    lastRequestAt = Date.now();

    if (!response.ok) {
      throw new Error(`Nominatim público HTTP ${response.status}`);
    }

    return response.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function reverseGeocode(lat, lng) {
  const fallback = `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}`;
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return fallback;
  const hit = await firstReverseHit(parsedLat, parsedLng);
  return labelFromMapped(hit) || fallback;
}

/** El pin del mapa conserva el clic. Solo nombra el punto si es calle+altura o un local. */
async function reverseGeocodeForPin(lat, lng) {
  const parsedLat = Number(lat);
  const parsedLng = Number(lng);
  if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) {
    return { precise: false, label: null };
  }
  const hit = await firstReverseHit(parsedLat, parsedLng);
  const precise = reverseHitIsPrecise(hit, parsedLat, parsedLng);
  return { precise, label: precise ? labelFromMapped(hit) : null };
}

function collectAutocompleteCandidates(items, query, merged, seenPlaceIds, seenCoords, seenLabels, bonusScore = 0, titleOverride = null, dedupeByLabel = true) {
  for (const item of items) {
    const placeId = item?.placeId
      || (Number.isFinite(item?.lat) && Number.isFinite(item?.lng)
        ? `coord:${item.lat.toFixed(6)},${item.lng.toFixed(6)}`
        : null);
    if (!placeId) continue;
    if (VAGUE_OSM_TYPES.has(item.osmType) && !item.address?.house_number && !item.address?.road && !item.poiName) {
      continue;
    }
    if (
      titleOverride
      && !item.poiName
      && item.osmType !== 'poi'
      && !OSM_POI_CLASSES.has(item.osmClass)
      && !['hospital', 'clinic', 'university', 'mall', 'marketplace', 'museum', 'stadium', 'bus_station', 'aerodrome'].includes(item.osmType)
    ) {
      continue;
    }
    const hasCoords = Number.isFinite(item?.lat) && Number.isFinite(item?.lng);
    if (hasCoords && !coordsAllowedForQuery(item.lat, item.lng, query)) continue;

    const coordKey = hasCoords
      ? `${item.lat.toFixed(3)},${item.lng.toFixed(3)}`
      : `id:${placeId}`;
    if (seenPlaceIds.has(placeId) || seenCoords.has(coordKey)) continue;

    const poiBonus = (item.poiName || item.osmType === 'poi') ? 0.2 : 0;
    const suggestion = toAutocompleteSuggestion({ ...item, placeId }, query, bonusScore + poiBonus, titleOverride);
    if (suggestion.score < MIN_AUTOCOMPLETE_SCORE) continue;
    // Descartar resultados con título demasiado corto (ruido de OSM como "A", "B", etc.)
    if (suggestion.title && suggestion.title.length <= 2 && !suggestion.title.match(/^\d/)) continue;

    const labelKey = normalizePoiText(suggestion.address);
    if (dedupeByLabel && labelKey && seenLabels.has(labelKey)) continue;

    seenPlaceIds.add(placeId);
    seenCoords.add(coordKey);
    if (labelKey) seenLabels.add(labelKey);
    merged.push(suggestion);
  }
}

function foldStreetText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function roadTokenOverlap(query, road) {
  const q = foldStreetText(query);
  const tokens = foldStreetText(road).split(/\s+/).filter((token) => token.length >= 3);
  return tokens.filter((token) => q.includes(token)).length;
}

/** Si hay homónimas, se queda la calle cuyo nombre comparte más palabras con la consulta. */
function preferSpecificRoad(query, matches) {
  if (!matches || matches.length < 2) return matches || [];
  const scored = matches.map((hit) => ({
    hit,
    score: roadTokenOverlap(query, hit?.address?.road),
  }));
  const best = Math.max(...scored.map((item) => item.score));
  if (best <= 0) return matches;
  return scored.filter((item) => item.score === best).map((item) => item.hit);
}

function roadAppearsInQuery(query, road) {
  const number = pickPrimaryHouseNumber(query);
  if (number == null) return false;
  return sameNumberedStreet(String(road || ''), query, number);
}

function georefHitMatchesStreetQuery(hit, query) {
  const wanted = pickPrimaryHouseNumber(query);
  const got = Number(hit?.address?.house_number);
  if (wanted == null || !Number.isFinite(got) || got !== wanted) return false;
  if (!coordsAllowedForQuery(hit.lat, hit.lng, query)) return false;
  if (namedLocalityIsOutsideCapital(query) && isWithinSaltaCapital(hit.lat, hit.lng)) return false;
  return roadAppearsInQuery(query, hit?.address?.road);
}

/** Georef tiene calles homónimas con la misma altura (calle Alvarado y Pje. Ministro Alvarado, a 1 km). */
const HOMONYM_STREET_METERS = 250;

function metersBetween(a, b) {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

async function locatedOfficialHouseHits(query) {
  let missingLabel = null;
  for (const candidate of expandAbbreviatedStreetQueries(query)) {
    const pack = await lookupGeorefHouseNumbers(candidate, 4).catch(() => ({ located: [], missingLabel: null }));
    if (!missingLabel && pack.missingLabel) missingLabel = pack.missingLabel;
    const ranked = preferSpecificRoad(
      candidate,
      (pack.located || []).filter((hit) => (
        georefHitMatchesStreetQuery(hit, candidate) || georefHitMatchesStreetQuery(hit, query)
      )),
    );
    if (ranked.length > 0) return { ranked, missingLabel };
  }
  return { ranked: [], missingLabel };
}

/** Con homónimas solo vale la que está junto a `near`; sin referencia no se adivina. */
function pickOfficialHouseNumber(matches, near = null) {
  const first = matches[0];
  if (!first) return null;
  const point = { lat: Number(near?.lat), lng: Number(near?.lng) };
  const nearOk = Number.isFinite(point.lat) && Number.isFinite(point.lng)
    && !(Math.abs(point.lat) < 0.0001 && Math.abs(point.lng) < 0.0001);
  const sameStreet = !matches.some((hit) => metersBetween(hit, first) > HOMONYM_STREET_METERS);
  if (sameStreet) {
    // Una sola calle: la altura oficial manda, aunque Google haya dejado el pin
    // en la otra punta (Leguizamón 1455 caía junto a Luis Güemes, altura ~2100).
    return first;
  }
  if (!nearOk) return null;
  const nearest = matches.reduce((best, hit) => (
    metersBetween(hit, point) < metersBetween(best, point) ? hit : best
  ));
  return metersBetween(nearest, point) <= HOMONYM_STREET_METERS ? nearest : null;
}

async function findOfficialHouseNumber(query, near = null) {
  const text = String(query || '').trim();
  if (pickPrimaryHouseNumber(text) == null) return null;
  if (looksLikeSaltaKnownPoi(text)) return null;
  const { ranked } = await locatedOfficialHouseHits(text);
  return pickOfficialHouseNumber(ranked, near);
}

function streetHouseQueryFromPlace(options = {}) {
  const title = String(options.title || '').trim();
  const subtitle = String(options.subtitle || '').trim();
  const formatted = String(options.formattedAddress || '').trim();
  const head = formatted.split(',')[0].trim();
  const locality = georefLocalityName(`${title} ${subtitle} ${formatted}`);
  for (const text of [title, head]) {
    if (pickPrimaryHouseNumber(text) == null) continue;
    if (looksLikeSaltaKnownPoi(text)) continue;
    if (locality && !georefLocalityName(text)) return `${text}, ${locality}`;
    return text;
  }
  return null;
}

function collectGeorefCandidates(items, query, merged, seenPlaceIds, seenCoords) {
  for (const item of items) {
    if (!item?.placeId) continue;
    if (!coordsAllowedForQuery(item.lat, item.lng, query)) continue;

    const coordKey = `${item.lat.toFixed(4)},${item.lng.toFixed(4)}`;
    if (seenPlaceIds.has(item.placeId) || seenCoords.has(coordKey)) continue;

    const label = formatNominatimLabelForQuery(item, query);
    const semantic = scoreCandidateAgainstQuery(label.full, query);
    const suggestion = {
      address: label.full || item.formattedAddress,
      placeId: item.placeId,
      lat: item.lat,
      lng: item.lng,
      title: label.title,
      subtitle: label.subtitle,
      score: GEOREF_AUTOCOMPLETE_BONUS + semantic * 0.08,
    };

    seenPlaceIds.add(item.placeId);
    seenCoords.add(coordKey);
    merged.push(suggestion);
  }
}

const streetPointCache = new Map();
const housePinCache = new Map();
const housePinFlight = new Map();
const HOUSE_PIN_TTL_MS = 30 * 60 * 1000;
const OFFICIAL_PIN_TIMEOUT_MS = 5000;

function stripStreetTypePrefix(value) {
  return String(value || '')
    .replace(/^(?:calle|avenida|avda|av|pasaje|pje|psje|diagonal|paseo)\.?\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Georef encuentra "Alsina 864" y no "Calle Dr A Alsina 864". */
function officialPinCandidates(text) {
  const expanded = expandAbbreviatedStreetQueries(text);
  const ordered = [];
  const add = (value) => {
    const next = String(value || '').replace(/\s+/g, ' ').trim();
    if (!next || pickPrimaryHouseNumber(next) == null) return;
    if (ordered.some((item) => item.toLowerCase() === next.toLowerCase())) return;
    ordered.push(next);
  };
  for (const item of expanded) {
    add(stripStreetTypePrefix(item));
    add(item);
  }
  ordered.sort((a, b) => a.length - b.length);
  const picked = ordered.slice(0, 2);
  const typed = ordered.find((item) => /^(?:avenida|av|avda|pasaje|pje|psje|calle|paseo|diagonal)\b/i.test(item));
  if (typed && !picked.some((item) => item.toLowerCase() === typed.toLowerCase())) picked.push(typed);
  return picked;
}
const streetMissUntil = new Map();
const STREET_MISS_MS = 10 * 60 * 1000;

function bareGeorefStreetName(nombre) {
  return foldStreetText(nombre)
    .replace(/^(pje|psje|pasaje|av|avda|avenida|calle|diag|diagonal)\s+/, '')
    .trim();
}

function streetCacheKey(street) {
  return `${street.type}|${street.nameKey}`;
}

function rememberStreetMiss(key) {
  streetMissUntil.set(key, Date.now() + STREET_MISS_MS);
}

async function locateCatalogStreet(street) {
  const key = streetCacheKey(street);
  if (streetPointCache.has(key)) return streetPointCache.get(key);
  if ((streetMissUntil.get(key) || 0) > Date.now()) return null;

  try {
    const calles = await fetchGeorefCalles(street.name, { max: 8 });
    const wanted = foldStreetText(street.name);
    const calle = (Array.isArray(calles) ? calles : []).find((item) => {
      const name = bareGeorefStreetName(item?.nombre);
      const category = foldStreetText(item?.categoria);
      const typeOk = !category
        || category.includes(street.type === 'pasaje' ? 'pasaje' : street.type === 'avenida' ? 'avenida' : 'calle');
      return typeOk && name === wanted;
    });
    if (!calle) {
      rememberStreetMiss(key);
      return null;
    }

    const height = Number(calle?.altura?.inicio?.izquierda || calle?.altura?.inicio?.derecha || 0);
    const hits = await searchGeorefAddress(`${calle.nombre} ${height > 0 ? height : 1}`, 2);
    const point = hits[0] || null;
    if (!point) {
      rememberStreetMiss(key);
      return null;
    }
    streetMissUntil.delete(key);
    streetPointCache.set(key, point);
    return point;
  } catch {
    return null;
  }
}

async function locateStreetTitle(title) {
  const [street] = searchStreetCatalog(title, 1);
  if (!street) return null;
  return locateCatalogStreet(street);
}

function suggestionHasPin(item) {
  const lat = Number(item?.lat);
  const lng = Number(item?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001);
}

/** Una calle del padrón solo sigue en la lista si tiene un punto usable. */
async function keepLocatableSuggestions(items) {
  const located = await Promise.all((Array.isArray(items) ? items : []).map(async (item) => {
    if (!item) return null;
    if (suggestionHasPin(item)) return item;
    const placeId = String(item.placeId || '');
    if (!placeId.startsWith('street:')) return null;
    let title = item.title || '';
    try {
      title = decodeURIComponent(placeId.slice('street:'.length));
    } catch {
      title = item.title || '';
    }
    const point = await locateStreetTitle(title);
    if (!suggestionHasPin(point)) return null;
    return {
      ...item,
      lat: point.lat,
      lng: point.lng,
      placeId: point.placeId || item.placeId,
    };
  }));
  return located.filter(Boolean);
}

function streetSuggestion(street, point) {
  const title = street.fullLabel;
  const suggestion = {
    address: `${title}, Salta`,
    title,
    subtitle: 'Salta',
    placeId: `street:${encodeURIComponent(title)}`,
  };
  if (Number.isFinite(point?.lat) && Number.isFinite(point?.lng)) {
    suggestion.lat = point.lat;
    suggestion.lng = point.lng;
    if (point.placeId) suggestion.placeId = point.placeId;
  }
  return suggestion;
}

/** Calles y pasajes del padrón. El punto se resuelve al elegir, sin esperar al mapa. */
function suggestionsForStreetCatalog(query, limit) {
  return searchStreetCatalog(query, limit).map((street) => (
    streetSuggestion(street, streetPointCache.get(streetCacheKey(street)) || null)
  ));
}

function housePinKey(query) {
  return String(query || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\b(salta|argentina|capital)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Altura oficial de Georef, cacheada. No llama a Google. */
async function officialHousePin(query) {
  const text = String(query || '').trim();
  const pinned = findPinnedAddress(text);
  if (pinned) {
    const suggestion = pinnedAddressSuggestion(pinned);
    return {
      lat: suggestion.lat,
      lng: suggestion.lng,
      formattedAddress: suggestion.formattedAddress,
      placeId: suggestion.placeId,
      title: suggestion.title,
      subtitle: suggestion.subtitle,
      geocodeSource: 'pinned',
    };
  }
  if (pickPrimaryHouseNumber(text) == null) return null;
  const key = housePinKey(text);
  if (!key) return null;
  const cached = housePinCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.pin;
  if (housePinFlight.has(key)) return housePinFlight.get(key);

  const job = (async () => {
    const queries = officialPinCandidates(text);
    const packs = await Promise.all((queries.length ? queries : [text]).map(async (candidate) => {
      const pack = await withTimeout(
        lookupGeorefHouseNumbers(candidate, 2).catch(() => ({ located: [] })),
        OFFICIAL_PIN_TIMEOUT_MS,
        { located: [] },
      );
      return { candidate, located: pack?.located || [] };
    }));
    let best = null;
    let bestScore = -1;
    for (const pack of packs) {
      const ranked = preferSpecificRoad(
        text,
        pack.located.filter((hit) => (
          georefHitMatchesStreetQuery(hit, pack.candidate) || georefHitMatchesStreetQuery(hit, text)
        )),
      );
      const hit = pickOfficialHouseNumber(ranked);
      if (!hit || !Number.isFinite(Number(hit.lat)) || !Number.isFinite(Number(hit.lng))) continue;
      const score = roadTokenOverlap(text, hit?.address?.road);
      if (best && score <= bestScore) continue;
      best = hit;
      bestScore = score;
    }
    if (!best) return null;
    const label = formatNominatimLabelForQuery(best, text);
    const formattedAddress = concreteAddress(text, label.full || best.formattedAddress);
    if (!formattedAddress) return null;
    const pin = {
      lat: Number(best.lat),
      lng: Number(best.lng),
      formattedAddress,
      placeId: best.placeId || null,
      title: label.title || text,
      subtitle: label.subtitle || 'Salta',
      geocodeSource: 'georef',
    };
    housePinCache.set(key, { pin, expires: Date.now() + HOUSE_PIN_TTL_MS });
    return pin;
  })().finally(() => {
    housePinFlight.delete(key);
  });

  housePinFlight.set(key, job);
  return job;
}

/** Pone lat/lng oficial en las calles que todavía no tienen punto. */
async function attachOfficialHousePins(items) {
  const list = Array.isArray(items) ? items : [];
  return Promise.all(list.map(async (item) => {
    if (!item) return item;
    const lat = Number(item.lat);
    const lng = Number(item.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
      return item;
    }
    const label = String(item.title || item.address || '').trim();
    if (pickPrimaryHouseNumber(label) == null) return item;
    const pin = await officialHousePin(label).catch(() => null);
    if (!pin) return item;
    return {
      ...item,
      lat: pin.lat,
      lng: pin.lng,
      placeId: pin.placeId || item.placeId,
      address: pin.formattedAddress || item.address,
      title: item.title || pin.title,
      subtitle: pin.subtitle || item.subtitle,
      geocodeSource: 'georef',
    };
  }));
}

/** Lista la calle con la altura escrita, sin red. "san juan 300" → Calle San Juan 300. */
function instantStreetSuggestions(query, limit = 6) {
  const number = pickPrimaryHouseNumber(query);
  return suggestionsForStreetCatalog(query, limit).map((item) => {
    if (number == null || pickPrimaryHouseNumber(item.title) != null) return item;
    const title = `${item.title} ${number}`;
    return {
      ...item,
      title,
      address: `${title}, Salta`,
      placeId: `street:${encodeURIComponent(title)}`,
    };
  });
}

async function autocompleteAddressSalta(query, limit = 8, options = {}) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];

  const pins = findPinnedAddresses(trimmed);
  if (pins.length) return pins.slice(0, limit).map(pinnedAddressSuggestion);

  try {
    // Autocomplete exclusivo vía Google Places (New) + Place Details Essentials al elegir.
    if (GOOGLE_POI_AUTOCOMPLETE_ENABLED && isGoogleConfigured()) {
      const expand = options?.expand === true;
      const googleHits = await googleSearchPoi(trimmed, Math.max(limit + 4, 12), {
        sessionToken: options?.sessionToken,
        expand,
        near: options?.near,
      }).catch(() => []);

      const merged = [];
      const seenPlaceIds = new Set();
      const seenCoords = new Set();
      const seenLabels = new Set();

      // En búsqueda ampliada, dos sucursales con igual rótulo (misma avenida) son
      // lugares distintos: no se descartan por rótulo repetido.
      collectAutocompleteCandidates(
        googleHits,
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        2.1,
        null,
        !expand,
      );

      const hasHouseNumber = pickPrimaryHouseNumber(trimmed) != null;
      if (hasHouseNumber && !expand) {
        const official = (await locatedOfficialHouseHits(trimmed)).ranked;
        const best = pickOfficialHouseNumber(official);
        // Homónimas: Google ya nombra cada una ("Pje. Ministro Alvarado 69") y al elegirla
        // getPlaceDetails toma la oficial más cercana. Filas Georef iguales solo confunden.
        if (best || merged.length === 0) {
          collectGeorefCandidates(official, trimmed, merged, seenPlaceIds, seenCoords);
        }
        if (best) {
          for (const item of merged) {
            if (String(item.placeId || '').startsWith('georef:')) continue;
            const blob = `${item.title || ''} ${item.address || ''}`;
            if (pickPrimaryHouseNumber(blob) !== pickPrimaryHouseNumber(trimmed)) continue;
            if (!roadAppearsInQuery(blob, best.address?.road)) continue;
            item.lat = best.lat;
            item.lng = best.lng;
          }
        }
      }

      // Búsqueda ampliada con ubicación conocida: sucursales de la más cercana a la más lejana.
      const byDistance = !hasHouseNumber && merged.length > 0 && merged.every((item) => item.byDistance);
      merged.sort(byDistance
        ? (a, b) => a.distanceMeters - b.distanceMeters
        : (a, b) => b.score - a.score);
      if (hasHouseNumber) {
        merged.sort((a, b) => {
          const aGeoref = String(a.placeId || '').startsWith('georef:');
          const bGeoref = String(b.placeId || '').startsWith('georef:');
          if (aGeoref && !bGeoref) return -1;
          if (!aGeoref && bGeoref) return 1;
          return 0;
        });
      }
      return merged.slice(0, limit).map(({ score, byDistance: _byDistance, ...item }) => item);
    }

    const searchQueries = buildAddressSearchQueries(trimmed).slice(0, MAX_AUTOCOMPLETE_VARIANTS);
    const knownPoi = resolveSaltaKnownPoi(trimmed);
    const hasHouseNumber = pickPrimaryHouseNumber(trimmed) != null;
    const useOsmPoi = shouldSearchOsmPoi(trimmed);
    // Fallback legacy sin Google: Nominatim/Georef/TomTom.
    const forcePoiSearch = !hasHouseNumber && trimmed.length >= 4;
    ensureStreetCatalog();
    const catalogVariantCount = getCatalogAddressVariants(trimmed, 8).length;

    const primaryQuery = useOsmPoi
      ? (knownPoi?.geocodeQuery || buildPoiAutocompleteQueries(trimmed)[0] || trimmed)
      : (searchQueries[0] || trimmed);
    const knownPoiTitleOverride = (knownPoi && knownPoi.id !== 'shopping')
      ? (knownPoi.label || null)
      : null;

    const merged = [];
    const seenPlaceIds = new Set();
    const seenCoords = new Set();
    const seenLabels = new Set();

    // Fast-path: calle + altura (caso más común en despacho) con mínimo costo/latencia.
    if (hasHouseNumber) {
      const matchingGeoref = (await locatedOfficialHouseHits(trimmed)).ranked;
      collectGeorefCandidates(matchingGeoref, trimmed, merged, seenPlaceIds, seenCoords);
      if (merged.length > 0) {
        return merged.slice(0, limit).map(({ score, ...item }) => item);
      }

      const [structuredHits, geocodeHits] = await Promise.all([
        withTimeout(searchStructuredAddress(trimmed).catch(() => []), 2000, []),
        withTimeout(
          searchNominatimVariant(buildSearchQuery(trimmed), Math.max(limit, 6)).catch(() => []),
          2000,
          [],
        ),
      ]);

      collectAutocompleteCandidates(
        structuredHits,
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        0.28,
      );
      collectAutocompleteCandidates(
        geocodeHits,
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        0.22,
      );

      merged.sort((a, b) => {
        const aGeoref = String(a.placeId || '').startsWith('georef:');
        const bGeoref = String(b.placeId || '').startsWith('georef:');
        if (aGeoref && !bGeoref) return -1;
        if (!aGeoref && bGeoref) return 1;
        return b.score - a.score;
      });

      return merged.slice(0, limit).map(({ score, ...item }) => item);
    }

    if (knownPoi?.pollSeeds?.length) {
      collectAutocompleteCandidates(
        suggestionsFromKnownPoiSeeds(knownPoi, trimmed),
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        2.4,
      );
      if (merged.length > 0) {
        merged.sort((a, b) => b.score - a.score);
        return merged.slice(0, limit).map(({ score, ...item }) => item);
      }
    }

    if (!hasHouseNumber) {
      const streetHits = await suggestionsForStreetCatalog(trimmed, limit);
      if (streetHits.length > 0) return streetHits;
    }

    // Legacy sin Google: POIs y calles vía Nominatim/Georef.
    const [primaryHits, structuredHits, georefHits, poiHits, geocodeHits] = await Promise.all([
      searchNominatimVariant(primaryQuery, limit).catch(() => []),
      Promise.resolve([]),
      Promise.resolve([]),
      (useOsmPoi || forcePoiSearch)
        ? searchNominatimPoi(trimmed, Math.max(limit + 2, 8)).catch(() => [])
        : Promise.resolve([]),
      Promise.resolve([]),
    ]);

    // ── 2. Georef (precisión para direcciones con número de calle) ─────────
    collectGeorefCandidates(georefHits, trimmed, merged, seenPlaceIds, seenCoords);

    // ── 3. Nominatim (complementario / fallback) ───────────────────────────
    collectAutocompleteCandidates(
      structuredHits,
      trimmed,
      merged,
      seenPlaceIds,
      seenCoords,
      seenLabels,
      hasHouseNumber ? 0.22 : 0,
    );
    collectAutocompleteCandidates(
      primaryHits,
      trimmed,
      merged,
      seenPlaceIds,
      seenCoords,
      seenLabels,
      knownPoi ? 0.55 : 0.12,
      knownPoiTitleOverride,
    );
    collectAutocompleteCandidates(
      poiHits,
      trimmed,
      merged,
      seenPlaceIds,
      seenCoords,
      seenLabels,
      hasHouseNumber ? 0.18 : (useOsmPoi ? 0.35 : 0.24),
    );
    collectAutocompleteCandidates(
      geocodeHits,
      trimmed,
      merged,
      seenPlaceIds,
      seenCoords,
      seenLabels,
      hasHouseNumber ? 0.28 : 0,
    );

    if (merged.length < limit && searchQueries.length > 1 && !useOsmPoi) {
      const extraHits = await runVariantsInBatches(searchQueries.slice(1, 4), limit);
      collectAutocompleteCandidates(extraHits, trimmed, merged, seenPlaceIds, seenCoords, seenLabels, 0);
    }

    if (merged.length < limit && knownPoi) {
      const poiQueries = getKnownPoiSearchQueries(knownPoi).slice(0, 3);
      const poiBatches = await Promise.all(
        poiQueries.map(async (q) => {
          const variantHits = await searchNominatimVariant(q, 4).catch(() => []);
          return variantHits;
        }),
      );
      collectAutocompleteCandidates(
        poiBatches.flat(),
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        0.52,
        knownPoiTitleOverride,
      );
    }

    // Fallback TomTom: último recurso si el padrón y el mapa propio no alcanzaron.
    if (useOsmPoi && !hasHouseNumber && merged.length < 2) {
      const tomtomHits = await searchTomTomPoiFallback(trimmed, Math.max(limit, 6)).catch(() => []);
      collectAutocompleteCandidates(
        tomtomHits,
        trimmed,
        merged,
        seenPlaceIds,
        seenCoords,
        seenLabels,
        0.38,
      );
    }

    if (merged.length < limit && catalogVariantCount > 1 && !useOsmPoi) {
      const catalogHits = await geocodeCatalogCandidates(trimmed);
      collectAutocompleteCandidates(catalogHits, trimmed, merged, seenPlaceIds, seenCoords, seenLabels, 0.15);
    }

    merged.sort((a, b) => b.score - a.score);

    if (hasHouseNumber && georefHits.length > 0) {
      merged.sort((a, b) => {
        const aGeoref = String(a.placeId || '').startsWith('georef:');
        const bGeoref = String(b.placeId || '').startsWith('georef:');
        if (aGeoref && !bGeoref) return -1;
        if (!aGeoref && bGeoref) return 1;
        return b.score - a.score;
      });
    }

    return merged.slice(0, limit).map(({ score, ...item }) => item);
  } catch {
    return [];
  }
}

async function getPlaceDetails(placeId, options = {}) {
  const id = String(placeId || '').trim();
  if (!id) throw new Error('place_id inválido');

  if (id.startsWith('pinned:')) {
    const pinned = pinnedAddressById(id);
    if (!pinned) throw new Error('No se pudo obtener detalles del lugar');
    const suggestion = pinnedAddressSuggestion(pinned);
    return {
      lat: suggestion.lat,
      lng: suggestion.lng,
      formattedAddress: suggestion.formattedAddress,
      placeId: suggestion.placeId,
      title: suggestion.title,
      subtitle: suggestion.subtitle,
      geocodeSource: 'pinned',
    };
  }

  if (isGooglePlaceId(id)) {
    const details = await getGooglePlaceDetails(id, {
      sessionToken: options?.sessionToken,
      formattedAddress: options?.formattedAddress,
      title: options?.title,
      subtitle: options?.subtitle,
    });
    // El punto de Google es el de ese lugar: solo se cambia si cayó en otra calle (lejos de la
    // altura oficial). Las homónimas cercanas ("Güemes 150" y Paseo Güemes, a 400 m) se respetan.
    const streetQuery = streetHouseQueryFromPlace(options);
    const official = streetQuery ? await officialPointWhenOffStreet(streetQuery, details) : null;
    return official
      ? { ...details, lat: Number(official.lat), lng: Number(official.lng), geocodeSource: 'georef' }
      : details;
  }

  if (id.startsWith('georef:')) {
    const mapped = await resolveGeorefPlaceId(id);
    if (!mapped) {
      throw new Error('No se pudo obtener detalles del lugar');
    }
    const label = formatNominatimDisplayLabel(mapped);
    return {
      lat: mapped.lat,
      lng: mapped.lng,
      formattedAddress: label.full || mapped.formattedAddress,
      placeId: id,
      geocodeSource: 'georef',
    };
  }

  if (id.startsWith('street:')) {
    const title = decodeURIComponent(id.slice('street:'.length));
    try {
      const resolved = await geocodeAddress(title);
      if (Number.isFinite(Number(resolved?.lat)) && Number.isFinite(Number(resolved?.lng))) {
        return {
          ...resolved,
          placeId: resolved.placeId || id,
          title: resolved.title || title,
          subtitle: resolved.subtitle || 'Salta',
        };
      }
    } catch {
      // Sigue con el padrón abreviado.
    }
    if (pickPrimaryHouseNumber(title) != null) {
      const { ranked } = await locatedOfficialHouseHits(title);
      const best = pickOfficialHouseNumber(ranked);
      if (best) {
        const label = formatNominatimLabelForQuery(best, title);
        return {
          lat: best.lat,
          lng: best.lng,
          formattedAddress: concreteAddress(title, label.full || best.formattedAddress),
          placeId: best.placeId || id,
          geocodeSource: 'georef',
          title,
          subtitle: 'Salta',
        };
      }
    }
    const point = await locateStreetTitle(title);
    if (!point) throw new Error('No se pudo obtener detalles del lugar');
    const label = formatNominatimLabelForQuery(point, title);
    return {
      lat: point.lat,
      lng: point.lng,
      formattedAddress: concreteAddress(title, label.full || point.formattedAddress),
      placeId: point.placeId || id,
      geocodeSource: 'georef',
      title,
      subtitle: 'Salta',
    };
  }

  if (id.startsWith('coord:')) {
    const [latRaw, lngRaw] = id.slice(6).split(',');
    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new Error('No se pudo obtener detalles del lugar');
    }
    return { lat, lng, formattedAddress: await reverseGeocode(lat, lng) };
  }

  if (GOOGLE_POI_AUTOCOMPLETE_ENABLED && isGoogleConfigured()) {
    throw new Error('Se requiere un placeId de Google Places (google:...)');
  }

  const data = await nominatimFetch('/lookup', {
    place_ids: id,
    addressdetails: '1',
  });

  const item = Array.isArray(data) ? data[0] : null;
  const mapped = mapNominatimResult(item);
  if (!mapped) {
    throw new Error('No se pudo obtener detalles del lugar');
  }

  const label = formatNominatimDisplayLabel(mapped);
  return {
    lat: mapped.lat,
    lng: mapped.lng,
    formattedAddress: label.full || mapped.formattedAddress,
  };
}

module.exports = {
  geocodeAddress,
  lookupGoogleHousePoint,
  geocodeAddressMultiple,
  reverseGeocode,
  reverseGeocodeForPin,
  reverseHitIsPrecise,
  autocompleteAddressSalta,
  instantStreetSuggestions,
  officialHousePin,
  attachOfficialHousePins,
  getPlaceDetails,
  keepLocatableSuggestions,
  pickOfficialHouseNumber,
  buildSearchQuery,
  mapNominatimResult,
  sortNominatimResults,
  scoreCombinedCandidate,
};

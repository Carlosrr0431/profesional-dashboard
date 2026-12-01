/**
 * Normalización de direcciones de Salta Capital — compartido entre passenger-app y dashboard.
 * Misma lógica que profesional-dashboard/app/api/Agente_IA/route.js (normalizeAddressPhrase, catálogo, variantes).
 */

const { SALTA_STREETS_FALLBACK } = require('./salta-streets-fallback');
const { resolveSaltaKnownPoi, getKnownPoiSearchQueries, looksLikeSaltaKnownPoi, extractStreetHintAlongsidePoi } = require('./salta-known-pois');

function sanitizeAddressInput(address) {
  if (!address || typeof address !== 'string') return '';
  return address.replace(/[<>{}[\]\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** "Güemes 2046 por favor" no es parte de la calle. */
function stripAddressCourtesy(value) {
  return String(value || '')
    .replace(/\bx\s+favor\b/gi, ' ')
    .replace(/\b(?:por\s+favor|porfa|porfis|please|pls|gracias)\b/gi, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,+/g, ',')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[,\s]+|[,\s]+$/g, '');
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function normalizeForMatch(value) {
  return normalizeText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True cuando Google/Place Details devolvió solo localidad/CP
 * (ej. "A4400 Salta, Salta Province, Argentina") sin calle útil.
 */
function isVagueLocalityAddress(value) {
  const norm = normalizeForMatch(value);
  if (!norm) return true;
  const withoutLocality = norm
    .replace(/\b(a\d{4}[a-z]{0,3}|salta|capital|argentina|province|provincia)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutLocality.length < 3;
}

/**
 * Label legible para intersecciones cuando el geocode genérico pierde las calles.
 * "alvarado esquina santa fe" → "Alvarado y Santa Fe, Salta"
 */
function formatIntersectionLabelFromQuery(query) {
  let cleaned = sanitizeAddressInput(query || '');
  if (!cleaned) return '';

  cleaned = cleaned
    .replace(/,?\s*salta(?:\s+capital)?(?:\s*,?\s*argentina)?\s*$/i, '')
    .replace(/\s*&\s*/g, ' y ')
    .replace(/\besquina(?:\s+con)?\b/gi, 'y')
    .replace(/\s+x\s+/gi, ' y ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  const titled = cleaned
    .split(/\s+/)
    .map((token) => {
      if (/^(y|e|de|del|la|el|los|las)$/i.test(token)) return token.toLowerCase();
      return token.charAt(0).toUpperCase() + token.slice(1);
    })
    .join(' ')
    .replace(/\s+y\s+/gi, ' y ');

  return /,\s*salta\b/i.test(titled) ? titled : `${titled}, Salta`;
}

function tokenizeAddress(value) {
  return normalizeForMatch(value)
    .split(' ')
    .filter((token) => token.length > 1 && !['de', 'del', 'la', 'el', 'en', 'y', 'al', 'a'].includes(token));
}

function extractNumbers(value) {
  const matches = String(value || '').match(/\b\d{1,5}\b/g);
  return new Set((matches || []).map((n) => Number(n)));
}

function normalizeAddressKey(value) {
  return normalizeForMatch(value)
    .replace(/\b(avda|av\.|avenida)\b/g, 'avenida')
    .replace(/\bgral\b/g, 'general')
    .replace(/\bc\/?\b/g, 'calle')
    .replace(/\s+/g, ' ')
    .trim();
}

const HONORIFIC_TOKENS = new Set([
  'gral', 'general', 'dr', 'doctor', 'don', 'dna', 'cnel', 'coronel',
  'tte', 'teniente', 'cap', 'capitan', 'pbro', 'presbitero', 'ing', 'lic', 'prof',
]);

const GENERIC_ADDRESS_TOKENS = new Set([
  'calle',
  'avenida',
  'av',
  'avda',
  'pasaje',
  'pje',
  'ruta',
  'esquina',
  'altura',
  'salta',
  'capital',
  'argentina',
]);

const STREET_TYPE_LABELS = {
  calle: 'Calle',
  avenida: 'Avenida',
  pasaje: 'Pasaje',
  diagonal: 'Diagonal',
  ruta: 'Ruta',
  camino: 'Camino',
  paseo: 'Paseo',
};

function stripEmbeddedPhoneNumbers(text) {
  return String(text || '')
    .replace(/\b(?:cel(?:ular)?|tel(?:efono)?|mob(?:il)?|whatsapp|wpp)\s*:?\s*[\d\s\-+().]{7,}/gi, '')
    .replace(/\b(\d{1,5})-\d{5,}\b/g, '$1')
    .replace(/\b\d{8,}\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const SPANISH_HUNDREDS = {
  'doscient[ao]s': 200, 'trescient[ao]s': 300, 'cuatrocient[ao]s': 400,
  'quinient[ao]s': 500, 'seiscient[ao]s': 600, 'setecient[ao]s': 700,
  'ochocient[ao]s': 800, 'novecient[ao]s': 900, 'ciento?': 100,
};
const SPANISH_TENS = {
  veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50,
  sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
};

function convertSpanishNumbersInText(text) {
  let result = String(text || '');
  const tensAlternation = Object.keys(SPANISH_TENS).join('|');
  for (const [hPat, hVal] of Object.entries(SPANISH_HUNDREDS)) {
    const combinedPattern = new RegExp(
      `\\b${hPat}(?:\\s+(?:y\\s+)?(${tensAlternation}))?\\b`, 'gi'
    );
    result = result.replace(combinedPattern, (m, tens) => {
      const tVal = tens ? (SPANISH_TENS[tens.toLowerCase()] ?? 0) : 0;
      const total = hVal + tVal;
      return total > 0 ? String(total) : m;
    });
  }
  return result;
}

const SALTA_PHONETIC_CORRECTIONS = [
  [/\birig[uo]g[io]en\b/gi, 'Yrigoyen'],
  [/\birig[ou]ien\b/gi, 'Yrigoyen'],
  [/\byrigoy[ie]n\b/gi, 'Yrigoyen'],
  [/\burquis[ao]\b/gi, 'Urquiza'],
  [/\burguis[ao]\b/gi, 'Urquiza'],
  [/\burkisa\b/gi, 'Urquiza'],
  [/\b(?:geme[sz]?|gueme[sz]?|g[üu]eme[sz]?)\b/gi, 'Güemes'],
  [/\bespana\b/gi, 'España'],
  [/\bvalgrano\b/gi, 'Belgrano'],
  [/\bbalgrano\b/gi, 'Belgrano'],
  [/\bvelgrano\b/gi, 'Belgrano'],
  [/\bmitra\b/gi, 'Mitre'],
  [/\bmitr[ée]\b/gi, 'Mitre'],
  [/\balverdi\b/gi, 'Alberdi'],
  [/\balverdy\b/gi, 'Alberdi'],
  [/\balverd[ií]\b/gi, 'Alberdi'],
  [/\brivadabia\b/gi, 'Rivadavia'],
  [/\bribadavia\b/gi, 'Rivadavia'],
  [/\brivadab[ií]a\b/gi, 'Rivadavia'],
  [/\bpelegrini\b/gi, 'Pellegrini'],
  [/\bpelegr[ií]ni\b/gi, 'Pellegrini'],
  [/\bpeyegrini\b/gi, 'Pellegrini'],
  [/\bcaseiro[s]?\b/gi, 'Caseros'],
  [/\bkaseros\b/gi, 'Caseros'],
  [/\bcasero(?!s)\b/gi, 'Caseros'],
  [/\bnecochia\b/gi, 'Necochea'],
  [/\bnecochea\b/gi, 'Necochea'],
  [/\bsanmartin\b/gi, 'San Martín'],
  [/\bsan\s+mart[ií]n\b/gi, 'San Martín'],
  [/\bpuerred[oó]n\b/gi, 'Pueyrredón'],
  [/\bpueyred[oó]n\b/gi, 'Pueyrredón'],
  [/\bpueired[oó]n\b/gi, 'Pueyrredón'],
  [/\bsarmient[ou]\b/gi, 'Sarmiento'],
  [/\bsarmento\b/gi, 'Sarmiento'],
  [/\bsars?field\b/gi, 'Sarsfield'],
  [/\bjujuy\b/gi, 'Jujuy'],
  [/\bjujui\b/gi, 'Jujuy'],
  [/\bcastan[ae]r[ao]s\b/gi, 'Castañares'],
  [/\bcastaniares\b/gi, 'Castañares'],
  [/\bleguisam[oó]n\b/gi, 'Leguizamón'],
  [/\bleguisamon\b/gi, 'Leguizamón'],
  [/\bleguizamon\b/gi, 'Leguizamón'],
  [/\bzub[i]r[ia][ao]?\b/gi, 'Zuviría'],
  [/\bzuviria\b/gi, 'Zuviría'],
  [/\bbuenos\s+aire(?!s)\b/gi, 'Buenos Aires'],
  [/\bsantiag[ou]\s+del?\s+ester[ou]\b/gi, 'Santiago del Estero'],
  [/\bdean\s+funez\b/gi, 'Dean Funes'],
  [/\bde[aá]n\s+funes\b/gi, 'Dean Funes'],
  [/\bguardias\s+nacionales\b/gi, 'Guardias Nacionales'],
  [/\bbalcarce\b/gi, 'Balcarce'],
  [/\bbalcarse\b/gi, 'Balcarce'],
  [/\bvalcarce\b/gi, 'Balcarce'],
  [/\barenale[sz]?\b/gi, 'Arenales'],
  [/\barenale\b/gi, 'Arenales'],
  [/\blavaye\b/gi, 'Lavalle'],
  [/\blaval[l]?e\b/gi, 'Lavalle'],
  [/\bituzaing[oó]\b/gi, 'Ituzaingó'],
  [/\bitusaingo\b/gi, 'Ituzaingó'],
  [/\bmendos[ao]\b/gi, 'Mendoza'],
  [/\bmendosa\b/gi, 'Mendoza'],
  [/\bcordoba\b/gi, 'Córdoba'],
  [/\bcordova\b/gi, 'Córdoba'],
  [/\btucuman\b/gi, 'Tucumán'],
  [/\btukuman\b/gi, 'Tucumán'],
  [/\bcatamarca\b/gi, 'Catamarca'],
  [/\bkatamarca\b/gi, 'Catamarca'],
  [/\bentre\s+r[ií]os\b/gi, 'Entre Ríos'],
  [/\bsanta\s+f[eé]\b/gi, 'Santa Fe'],
  [/\bcorriente[sz]?\b/gi, 'Corrientes'],
  [/\bkorientes\b/gi, 'Corrientes'],
  [/\bpasan?\b/gi, 'Paseo'],
  [/\b(?:bern?ardo\s+)?[iy]rigoyen\b/gi, 'Yrigoyen'],
  [/\bavellaneda\b/gi, 'Avellaneda'],
  [/\baveyaneda\b/gi, 'Avellaneda'],
  [/\bmoreno\b/gi, 'Moreno'],
  [/\b[sz]u[aá]re[sz]\b/gi, 'Suárez'],
  [/\bsuares\b/gi, 'Suárez'],
  [/\bb[ao]livian?a?\b/gi, 'Bolivia'],
  [/\bboli[bv]ia\b/gi, 'Bolivia'],
  [/\bvirrey\s+toled[ou]\b/gi, 'Virrey Toledo'],
  [/\b[bv]irrey\s+toled[ou]\b/gi, 'Virrey Toledo'],
  [/\b20\s*de\s*feb?rero\b/gi, '20 de Febrero'],
  [/\bveinte\s+de\s+feb?rero\b/gi, '20 de Febrero'],
  [/\bjuan\s+gal[bv]e[sz]\b/gi, 'Juan Gálvez'],
  [/\bgalvez\b/gi, 'Gálvez'],
  [/\bosv?aldo\s+del+aqua\b/gi, 'Osvaldo Dellaqua'],
  [/\basunci[oó]n\b/gi, 'Asunción'],
  [/\basuncion\b/gi, 'Asunción'],
  [/\bdelgadiy?o\b/gi, 'Delgadillo'],
  [/\bdelgadillo\b/gi, 'Delgadillo'],
  [/\breyes\s+catol[ií]cos\b/gi, 'Reyes Católicos'],
  [/\bparag[uw]ay\b/gi, 'Paraguay'],
  [/\bparaguai\b/gi, 'Paraguay'],
  [/\buruguay\b/gi, 'Uruguay'],
  [/\buruguai\b/gi, 'Uruguay'],
  [/\bchile\b/gi, 'Chile'],
  [/\btres\s+cerrit[ou]s\b/gi, 'Tres Cerritos'],
  [/\bgrand?\s+bou?rg\b/gi, 'Grand Bourg'],
  [/\bgran\s+bou?rg\b/gi, 'Grand Bourg'],
  [/\bcastan[ae]res\b/gi, 'Castañares'],
  [/\blimache\b/gi, 'Limache'],
  [/\bsan\s+[bv]ernardo\b/gi, 'San Bernardo'],
  [/\bportal\s+de\s+les+er\b/gi, 'Portal de Lesser'],
  [/\bsirolli\b/gi, 'Sirolli'],
  [/\briganti\b/gi, 'Riganti'],
  [/\blo[bv]ald[ou]\b/gi, 'Lobaldo'],
  [/\bblanco\b/gi, 'Blanco'],
  [/\bmansi[iy]a\b/gi, 'Mansilla'],
  [/\beusebio\s+mansi[ly]a\b/gi, 'Eusebio Mansilla'],
  [/\bavda\.?\b/gi, 'Avenida'],
  [/\bbvar\.?\b/gi, 'Boulevard'],
  [/\bpje\.?\b/gi, 'Pasaje'],
];

const SALTA_STREET_EXPANSIONS = [
  [/\bmitre\b/gi, 'Bartolomé Mitre'],
  [/\balberdi\b/gi, 'Juan Bautista Alberdi'],
  [/\brivadavia\b/gi, 'Bernardino Rivadavia'],
  [/\bpellegrini\b/gi, 'Carlos Pellegrini'],
  [/\bpueyrred[oó]n\b/gi, 'Mariano Pueyrredón'],
  [/\bsarmiento\b/gi, 'Domingo F. Sarmiento'],
  [/\byrigoyen\b/gi, 'Hipólito Yrigoyen'],
  [/\bvelez\s+sarsfield\b/gi, 'Dr Velez Sarsfield'],
  [/\balvear\b/gi, 'Marcelo T. de Alvear'],
];

function applyPhoneticCorrections(text) {
  let result = String(text || '');
  for (const [pattern, replacement] of SALTA_PHONETIC_CORRECTIONS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

function applyStreetNameExpansions(text) {
  let result = String(text || '');
  // "Pte M T de Alvear" y "Marcelo T de Alvear" son la misma calle. Si se reemplaza
  // solo "alvear", queda "Pte M T de Marcelo T. de Alvear" y Google no la encuentra.
  result = result.replace(
    /\b(?:calle\s+)?(?:(?:pte|presidente)\.?\s+)?m\.?\s*t\.?\s+de\s+alvear\b/gi,
    'Marcelo T. de Alvear',
  );
  result = result.replace(/\bmarcelo\s+t\.?\s+de\s+alvear\b/gi, 'Marcelo T. de Alvear');
  const fold = (value) => String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  for (const [pattern, replacement] of SALTA_STREET_EXPANSIONS) {
    // Evitar duplicar nombres ya completos (ej. "Bartolomé Mitre" → "Bartolomé Bartolomé Mitre").
    if (fold(result).includes(fold(replacement))) continue;
    result = result.replace(pattern, replacement);
  }
  return result;
}

function normalizeStreetType(value) {
  const type = normalizeForMatch(value || '').replace(/\./g, '');
  if (type === 'av' || type === 'avda') return 'avenida';
  if (type === 'pje') return 'pasaje';
  return type;
}

function parseSaltaStreetCatalogEntry(label) {
  const cleanLabel = sanitizeAddressInput(label);
  if (!cleanLabel) return null;

  const match = cleanLabel.match(/^(calle|avenida|avda|av\.?|pasaje|pje\.?|diagonal|ruta|camino|paseo)\s+(.+)$/i);
  if (!match) return null;

  const type = normalizeStreetType(match[1]);
  const name = sanitizeAddressInput(match[2]);
  if (!name) return null;

  const nameKey = normalizeAddressKey(name);
  if (!nameKey) return null;
  if (nameKey === 's c' || nameKey === 'sc') return null;
  if (/^[a-z]$/.test(nameKey)) return null;

  const tokens = tokenizeAddress(nameKey)
    .filter((token) => token && token.length >= 2 && !GENERIC_ADDRESS_TOKENS.has(token));
  if (tokens.length === 0) return null;

  const normalizedType = STREET_TYPE_LABELS[type] ? type : 'calle';
  const fullLabel = `${STREET_TYPE_LABELS[normalizedType]} ${name}`;

  return {
    type: normalizedType,
    name,
    nameKey,
    tokens,
    fullLabel,
  };
}

function buildSaltaStreetTokenIndex(streets) {
  const tokenIndex = new Map();
  for (const street of streets || []) {
    const seenTokens = new Set();
    for (const token of street.tokens || []) {
      if (!token || token.length < 3 || seenTokens.has(token)) continue;
      seenTokens.add(token);
      if (!tokenIndex.has(token)) tokenIndex.set(token, []);
      tokenIndex.get(token).push(street);
    }
  }
  return tokenIndex;
}

function getFallbackSaltaStreetEntries() {
  const parsed = SALTA_STREETS_FALLBACK
    .map((item) => parseSaltaStreetCatalogEntry(item))
    .filter(Boolean);
  const seen = new Set();
  return parsed.filter((item) => {
    const key = `${item.type}|${item.nameKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

let saltaStreetCatalogCache = null;

function ensureStreetCatalog() {
  if (saltaStreetCatalogCache) return saltaStreetCatalogCache;
  const streets = getFallbackSaltaStreetEntries();
  saltaStreetCatalogCache = {
    streets,
    tokenIndex: buildSaltaStreetTokenIndex(streets),
  };
  return saltaStreetCatalogCache;
}

function getCatalogAddressVariants(address, maxResults = 4) {
  const input = sanitizeAddressInput(applyPhoneticCorrections(address || ''));
  if (!input) return [];

  const catalog = ensureStreetCatalog();
  if (!catalog.streets.length) return [];

  const normalizedInput = normalizeForMatch(input)
    .replace(/\b(?:salta|capital|argentina)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalizedInput) return [];

  const houseNumber = (normalizedInput.match(/\b\d{1,5}[a-z]?\b/i) || [null])[0];
  const streetSegment = normalizedInput
    .replace(/\bal\s+\d{1,5}[a-z]?\b/gi, ' ')
    .replace(/\b(?:altura|nro|numero|n)\s*\d{1,5}[a-z]?\b/gi, ' ')
    .replace(/\b\d{1,5}[a-z]?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const queryTokens = tokenizeAddress(streetSegment)
    .filter((token) => token && token.length >= 3 && !GENERIC_ADDRESS_TOKENS.has(token));
  if (queryTokens.length === 0) return [];

  const candidateMap = new Map();
  for (const token of queryTokens) {
    const tokenMatches = catalog.tokenIndex.get(token) || [];
    for (const street of tokenMatches) {
      const key = `${street.type}|${street.nameKey}`;
      if (!candidateMap.has(key)) {
        candidateMap.set(key, { street, overlap: 0 });
      }
      candidateMap.get(key).overlap += 1;
    }
  }

  const ranked = [...candidateMap.values()]
    .map(({ street, overlap }) => {
      const overlapScore = overlap / queryTokens.length;
      const fullTokenMatch = overlap >= queryTokens.length;
      let score = overlapScore;
      if (/\b(?:pasaje|pje)\b/i.test(normalizedInput) && street.type === 'pasaje') score += 0.2;
      if (/\b(?:avenida|avda|av)\b/i.test(normalizedInput) && street.type === 'avenida') score += 0.2;
      if (houseNumber) score += 0.05;
      if (street.type === 'avenida' && fullTokenMatch) score += 0.10;
      const nameTokenCount = (street.nameKey || '').split(/\s+/).length;
      if (nameTokenCount <= 3) score += 0.05;
      return { street, score, overlap };
    })
    .filter((item) => {
      if (queryTokens.length >= 2 && item.overlap < queryTokens.length) return false;
      return item.score >= 0.6;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults);

  const variants = [];
  const seenVariants = new Set();
  for (const item of ranked) {
    const withType = houseNumber
      ? `${item.street.fullLabel} ${houseNumber}, Salta`
      : `${item.street.fullLabel}, Salta`;
    const withoutType = houseNumber
      ? `${item.street.name} ${houseNumber}, Salta`
      : `${item.street.name}, Salta`;

    for (const candidate of [withType, withoutType]) {
      const key = normalizeAddressKey(candidate);
      if (!key || seenVariants.has(key)) continue;
      seenVariants.add(key);
      variants.push(candidate);
    }
  }

  return variants;
}

const STREET_QUERY_TYPES = {
  pasaje: 'pasaje',
  pje: 'pasaje',
  psje: 'pasaje',
  calle: 'calle',
  avenida: 'avenida',
  av: 'avenida',
  avda: 'avenida',
  diagonal: 'diagonal',
};

const STREET_QUERY_SKIP = new Set([
  ...GENERIC_ADDRESS_TOKENS,
  'de', 'del', 'la', 'las', 'los', 'el', 'y',
  'mza', 'manzana', 'lote', 'mz',
]);

const DATE_STREET_MONTHS = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre';

/** "10 de Octubre 265": el 10 es la calle y el 265 es la puerta. */
function dateStreetDoor(value) {
  const folded = normalizeForMatch(value);
  const match = folded.match(new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${DATE_STREET_MONTHS})\\b(?:\\s+(\\d{1,5}))?`));
  if (!match) return null;
  return {
    day: match[1],
    month: match[2],
    door: match[3] ? Number(match[3]) : null,
  };
}

/** Manzana y lote no son una altura de calle. */
function isParcelAddress(value) {
  return /\b(?:mza|manzana|lote|mz)\b/.test(normalizeForMatch(value));
}

/**
 * Calles y pasajes del padrón de Salta que coinciden con lo escrito.
 * "pasaje iruya" no devuelve una calle homónima.
 */
function searchStreetCatalog(query, limit = 8) {
  const catalog = ensureStreetCatalog();
  const tokens = normalizeForMatch(query).split(' ').filter(Boolean);
  if (!tokens.length) return [];

  let wantsType = null;
  const content = [];
  for (const token of tokens) {
    if (STREET_QUERY_TYPES[token]) {
      wantsType = STREET_QUERY_TYPES[token];
      continue;
    }
    if (STREET_QUERY_SKIP.has(token) || /^\d+$/.test(token) || token.length < 3) continue;
    content.push(token);
  }
  if (/\balvear\b/.test(normalizeForMatch(query))) {
    const withoutGivenName = content.filter((token) => token !== 'marcelo' && token !== 'presidente');
    if (withoutGivenName.some((token) => token === 'alvear')) {
      content.length = 0;
      content.push(...withoutGivenName);
    }
  }
  if (!content.some((token) => token.length >= 3)) return [];

  const dated = dateStreetDoor(query);
  const hits = [];
  for (const street of catalog.streets) {
    if (wantsType && street.type !== wantsType) continue;
    if (dated) {
      const name = normalizeForMatch(`${street.nameKey || ''} ${street.fullLabel || ''}`);
      const tokens = new Set(street.tokens || []);
      const sameDay = tokens.has(dated.day) || name.includes(`${dated.day} de ${dated.month}`);
      const sameMonth = tokens.has(dated.month) || name.includes(dated.month);
      if (!sameDay || !sameMonth) continue;
    }
    let exact = 0;
    const matches = content.every((token) => street.tokens.some((word) => {
      if (word === token) {
        exact += 1;
        return true;
      }
      return token.length >= 4 && word.startsWith(token);
    }));
    if (!matches) continue;
    hits.push({ street, exact });
  }

  hits.sort((a, b) => (
    b.exact - a.exact
    || a.street.tokens.length - b.street.tokens.length
    || a.street.fullLabel.localeCompare(b.street.fullLabel, 'es')
  ));

  return hits.slice(0, limit).map((item) => item.street);
}

function normalizeAddressPhrase(value) {
  const input = sanitizeAddressInput(value || '');
  if (!input) return '';

  if (/^(?:ac[aá](?:\s*nom[aá]s)?|aqu[ií]|donde\s+estoy|en\s+mi\s+cas[ao]|ac[aá]\s+estoy)$/i.test(input.trim())) return '';

  let work = stripEmbeddedPhoneNumbers(input);
  work = convertSpanishNumbersInText(work);
  work = applyPhoneticCorrections(work);

  const knownPoi = resolveSaltaKnownPoi(work);
  if (knownPoi?.geocodeQuery) {
    const streetHint = extractStreetHintAlongsidePoi(work, knownPoi);
    if (streetHint) {
      return sanitizeAddressInput(`${knownPoi.label} ${streetHint}, Salta, Argentina`);
    }
    return sanitizeAddressInput(knownPoi.geocodeQuery);
  }

  return sanitizeAddressInput(stripAddressCourtesy(
    work
      .replace(/\bavda\.?\b/gi, 'Avenida')
      .replace(/\bav\.?\b/gi, 'Avenida')
      .replace(/\bgral\.?\b/gi, 'General')
      .replace(/\bcnel\.?\b/gi, 'Coronel')
      .replace(/\btte\.?\b/gi, 'Teniente')
      .replace(/\bbvd\.?\b/gi, 'Boulevard')
      .replace(/\bbv\.?\b/gi, 'Boulevard')
      .replace(/\besq(?:uina)?\.?\s*/gi, 'y ')
      .replace(/\s+c\/\s*/gi, ' y ')
      .replace(/\bcasi\b/gi, 'y')
      .replace(/\bx\s+favor\b/gi, ' ')
      .replace(/\b(?:por\s+favor|porfa|porfis|please|pls|gracias)\b/gi, ' ')
      .replace(/\s+x\s+/gi, ' y ')
      .replace(/\bal\s+(\d{1,5})\b/gi, '$1')
      .replace(/\b(?:altura|nro\.?|numero|n[uú]mero)\s*(\d{1,5})\b/gi, '$1')
      .replace(/(^|[\s,.-])n\s*[°o]?\s*(\d{1,5})\b/gi, '$1$2')
      .replace(/\b(\d{1,5})\s+(?:dto\.?|depto\.?|departamento|dpto\.?|piso|of\.?|oficina|dep\.?|torre|bloque|block)?\s*[a-z]?\d{1,3}[a-z]?\b/gi, '$1')
      .replace(/^(?:en|por|desde|hasta|hacia|a)\s+/i, '')
      .trim()
  ));
}

function buildAddressSearchQueries(address) {
  const raw = sanitizeAddressInput(address);
  if (!raw) return [];

  const normalizedPhrase = normalizeAddressPhrase(raw) || raw;
  const base = sanitizeAddressInput(normalizedPhrase);
  if (!base) return [];

  const variants = [];
  const pushVariant = (item) => {
    const cleaned = sanitizeAddressInput(item);
    if (cleaned) variants.push(cleaned);
  };

  const knownPoi = resolveSaltaKnownPoi(raw) || resolveSaltaKnownPoi(base);
  if (knownPoi) {
    for (const q of getKnownPoiSearchQueries(knownPoi)) {
      pushVariant(q);
    }
  }

  const withSalta = /salta/i.test(base) ? base : `${base}, Salta`;
  const expandedBase = applyStreetNameExpansions(withSalta);
  if (expandedBase !== withSalta) {
    pushVariant(expandedBase);
  }
  pushVariant(withSalta);
  pushVariant(raw);
  if (raw !== base) pushVariant(`${raw}, Salta`);

  const noBarrioPrefix = withSalta.replace(/^barrio\s+/i, '').trim();
  if (noBarrioPrefix !== withSalta) pushVariant(noBarrioPrefix);
  pushVariant(withSalta.replace(/\besquina\s+con\b/gi, 'y'));

  const catalogVariants = getCatalogAddressVariants(withSalta, 6);
  for (const variant of catalogVariants) {
    pushVariant(variant);
  }

  const unique = new Set();
  const result = [];
  for (const variant of variants) {
    const key = normalizeForMatch(variant);
    if (!key || unique.has(key)) continue;
    unique.add(key);
    result.push(variant);
  }

  if (!result.some((item) => normalizeForMatch(item).includes('salta'))) {
    result.push(`${base}, Salta`);
  }

  return result.slice(0, 12);
}

const GREATER_SALTA_LOCALITY_PATTERNS = [
  /\bvilla san lorenzo\b/i,
  /\bcerrillos\b/i,
  /\bvaqueros\b/i,
  /\bchicoana\b/i,
  /\bcafayate\b/i,
  /\bmet[aá]n\b/i,
  /\brosario de lerma\b/i,
  /\b(?:^|,\s*)lerma\b/i,
  /\btartagal\b/i,
  /\boran\b/i,
  /\bembarcacion\b/i,
];

/** "Baca 538" es la única calle Baca del padrón: Jose Manuel Baca 538. */
function catalogStreetForShortQuery(query) {
  const text = String(query || '').trim();
  if (!text) return '';
  const hits = searchStreetCatalog(text, 4);
  if (hits.length !== 1) return '';
  const street = hits[0];
  const foldedQuery = normalizeForMatch(text);
  const foldedName = normalizeForMatch(street.nameKey || street.name || '');
  if (!foldedName || foldedQuery.includes(foldedName)) return '';
  const door = pickPrimaryHouseNumber(text);
  return door == null ? street.fullLabel : `${street.fullLabel} ${door}`;
}

function pickPrimaryHouseNumber(query) {
  if (isParcelAddress(query)) return null;
  const dated = dateStreetDoor(query);
  if (dated) return dated.door;
  const nums = [...extractNumbers(query)].filter((n) => n >= 1 && n <= 9999);
  return nums.length > 0 ? nums[0] : null;
}

/** "Siglo XXI manzana 356" coincide con el barrio, no con una calle llamada Manzanares. */
function parcelLookupText(value) {
  return normalizeForMatch(value)
    .replace(/\b(?:mza|manzana|mz|lote|casa)\s+\d{1,5}\b/g, ' ')
    .replace(/\b(?:mza|manzana|mz|lote)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parcelHitScore(blob) {
  const text = normalizeForMatch(blob).replace(/\bbo\b/g, 'barrio');
  let score = 0;
  if (/\b(barrio|mzna|manzana|mza)\b/.test(text)) score += 3;
  if (/\bsiglo\b/.test(text) && /\b(xxi|21)\b/.test(text)) score += 2;
  if (/\b(universidad|farmacia|comedor|cancha|sandwicheria)\b/.test(text) && !/\b(barrio|mzna|manzana)\b/.test(text)) {
    score -= 4;
  }
  return score;
}

function parcelPlaceAgrees(query, blob) {
  const skip = new Set(['mza', 'manzana', 'lote', 'mz', 'casa', 'barrio', 'salta', 'capital', 'argentina']);
  const tokens = (value) => normalizeForMatch(value)
    .split(' ')
    .filter((token) => token.length >= 4 && !skip.has(token) && !/^\d+$/.test(token));
  const wanted = tokens(query);
  if (!wanted.length) return false;
  const found = tokens(blob);
  return wanted.every((word) => found.some((other) => (
    other === word || other.startsWith(word) || word.startsWith(other)
  )));
}

/** "J. M. Leguizamon 1455" y "Cnel. Moldes al 200" también se buscan sin el título. */
function expandAbbreviatedStreetQueries(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const out = [];
  const add = (value) => {
    const next = String(value || '').replace(/\s+/g, ' ').replace(/^[,.\s]+|[,.\s]+$/g, '').trim();
    if (!next || out.some((item) => item.toLowerCase() === next.toLowerCase())) return;
    out.push(next);
  };
  const base = raw
    .replace(/,?\s*\b(?:salta|argentina|capital)\b/gi, ' ')
    .replace(/\b(?:al|altura)\s+(?=\d)/gi, ' ');
  const titles = /\b(?:dr|dra|av|avda|pje|psje|grl|gral|sr|sra|sta|sto|ing|arq|prof|lic|cnel|cn|cap|crio|tte|pte|pbro|bv|bvard|dna|don)\b\.?/gi;
  const withoutInitials = base
    .replace(/\b(?:[A-Za-z]\.){1,4}/g, ' ')
    .replace(/\b(?!(?:AV|DE|LA|EL|Y)\b)[A-Z]{1,2}(?=\s+[A-ZÁÉÍÓÚÑ])/g, ' ');
  add(raw);
  add(base);
  add(withoutInitials);
  add(withoutInitials.replace(titles, ' '));
  return out;
}

function scoreStreetNumberProximity(query, formattedAddress) {
  const primaryQueryNum = pickPrimaryHouseNumber(query);
  if (primaryQueryNum == null) return 0;

  const addressStr = String(formattedAddress || '');
  const addrNums = [...extractNumbers(formattedAddress)];

  const rangeRe = /\b(\d{1,5})\s*[-–]\s*(\d{1,5})\b/g;
  let rangeMatch;
  while ((rangeMatch = rangeRe.exec(addressStr)) !== null) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    const min = Math.min(low, high);
    const max = Math.max(low, high);
    if (primaryQueryNum >= min && primaryQueryNum <= max) {
      return 0.42;
    }
  }

  if (addrNums.length === 0) return -0.12;

  let best = -0.28;
  for (const n of addrNums) {
    if (n === primaryQueryNum) {
      return 0.48;
    }
    const diff = Math.abs(n - primaryQueryNum);
    if (diff <= 2) best = Math.max(best, 0.38);
    else if (diff <= 25) best = Math.max(best, 0.22);
    else if (diff <= 98) best = Math.max(best, 0.1);
    else if (
      diff >= 400
      || (primaryQueryNum < 1000 && n >= primaryQueryNum * 8)
      || String(n).startsWith(String(primaryQueryNum)) && n !== primaryQueryNum
    ) {
      best = Math.min(best, -0.42);
    }
  }
  return best;
}

function scoreSaltaCapitalLocality(formattedAddress) {
  const addr = String(formattedAddress || '');
  for (const pattern of GREATER_SALTA_LOCALITY_PATTERNS) {
    if (pattern.test(addr)) return -0.38;
  }
  if (/\ba4400\b/i.test(addr)) return 0.24;
  if (/\bsalta\b/i.test(addr)) return 0.2;
  return 0;
}

const PLACE_QUERY_SKIP = new Set([
  'salta', 'capital', 'argentina', 'calle', 'barrio', 'zona', 'altura', 'provincia', 'province',
]);

const ADDRESS_EQUIV = {
  gral: 'general',
  general: 'general',
  dr: 'doctor',
  doctor: 'doctor',
  dra: 'doctora',
  doctora: 'doctora',
  av: 'avenida',
  avda: 'avenida',
  avenida: 'avenida',
  pje: 'pasaje',
  psje: 'pasaje',
  pasaje: 'pasaje',
  paseo: 'paseo',
  primero: 'primero',
  i: 'primero',
  segundo: 'segundo',
  ii: 'segundo',
  tercero: 'tercero',
  iii: 'tercero',
  cuarto: 'cuarto',
  iv: 'cuarto',
  quinto: 'quinto',
  v: 'quinto',
};

const STREET_TYPE_TOKENS = new Set(['avenida', 'pasaje', 'paseo', 'calle']);

function addressTokens(text) {
  const raw = normalizeForMatch(text).split(' ').filter(Boolean);
  const out = [];
  raw.forEach((token, index) => {
    if (/^\d+$/.test(token) || PLACE_QUERY_SKIP.has(token)) return;
    if (token === 'p' && index === 0) {
      out.push('paseo');
      return;
    }
    const canon = ADDRESS_EQUIV[token] || token;
    if (canon.length >= 3) out.push(canon);
  });
  return out;
}

/**
 * El lugar resuelto es el que se pidió: cada palabra propia está en el rótulo
 * y, si había altura, esa altura también. "colectora 3" no es "Juan Pablo Segundo".
 */
function placeLabelMatchesQuery(query, label) {
  const asked = addressTokens(query);
  const found = new Set(addressTokens(label));
  if (!asked.length && pickPrimaryHouseNumber(query) == null) return false;
  if (asked.some((token) => !found.has(token))) return false;
  const number = pickPrimaryHouseNumber(query);
  if (number != null && !new RegExp(`\\b${number}\\b`).test(` ${normalizeForMatch(label)} `)) return false;
  return true;
}

/** Varias calles distintas para el mismo texto: no hay una sola dirección segura. */
function labelsAreOneStreet(query, labels) {
  const matching = (labels || []).filter((label) => placeLabelMatchesQuery(query, label));
  if (!matching.length) return false;
  const asked = new Set(addressTokens(query));
  const extras = matching.map((label) => addressTokens(label)
    .filter((token) => !asked.has(token) && !STREET_TYPE_TOKENS.has(token))
    .sort()
    .join(' '));
  return new Set(extras.filter(Boolean)).size <= 1;
}

function scoreCandidateAgainstQuery(formattedAddress, query) {
  const queryTokens = new Set(tokenizeAddress(query));
  const addressTokens = new Set(tokenizeAddress(formattedAddress || ''));
  const normalizedFormatted = normalizeForMatch(formattedAddress || '');
  const normalizedQuery = normalizeForMatch(query || '');

  let tokenOverlap = 0;
  queryTokens.forEach((token) => {
    if (addressTokens.has(token)) tokenOverlap += 1;
  });

  let score = queryTokens.size > 0 ? tokenOverlap / queryTokens.size : 0;

  const queryNumbers = extractNumbers(query);
  const addressNumbers = extractNumbers(formattedAddress);
  if (queryNumbers.size > 0) {
    let matchedNumbers = 0;
    queryNumbers.forEach((num) => {
      if (addressNumbers.has(num)) matchedNumbers += 1;
    });
    score += matchedNumbers > 0 ? 0.2 : -0.2;
    score += scoreStreetNumberProximity(query, formattedAddress);
  }

  const CITY_STOPWORDS = new Set(['salta', 'argentina', 'capital', 'a4400']);
  const contentQueryTokens = [...queryTokens].filter((t) => !CITY_STOPWORDS.has(t) && !/^\d+$/.test(t));
  if (contentQueryTokens.length > 0) {
    const matchedContent = contentQueryTokens.filter((t) => addressTokens.has(t)).length;
    if (matchedContent < contentQueryTokens.length) {
      score -= 0.45 * (contentQueryTokens.length - matchedContent) / contentQueryTokens.length;
    }
    if (normalizedFormatted.includes(normalizedQuery.replace(/\bsalta\b/g, '').trim())) {
      score += 0.15;
    }
  }

  score += scoreSaltaCapitalLocality(formattedAddress);

  return score;
}

function formatAutocompleteInput(query) {
  const safeQuery = sanitizeAddressInput(query);
  if (!safeQuery) return '';
  return /salta/i.test(safeQuery) ? safeQuery : `${safeQuery}, Salta`;
}

function formatAddressSuggestion(fullAddress) {
  const raw = sanitizeAddressInput(fullAddress);
  if (!raw) return { title: '', subtitle: '' };

  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  const title = parts[0] || raw;
  const subtitle = parts.slice(1).join(', ');

  return { title, subtitle };
}

function parseStreetHouseFromQuery(query) {
  const normalized = normalizeAddressPhrase(query) || sanitizeAddressInput(query);
  if (!normalized) return { street: '', houseNumber: null };

  const trailingNumber = normalized.match(/^(.+?)\s+(\d{1,5})$/);
  if (trailingNumber) {
    return { street: trailingNumber[1].trim(), houseNumber: trailingNumber[2] };
  }

  const leadingNumber = normalized.match(/^(\d{1,5})\s+(.+)$/);
  if (leadingNumber) {
    return { street: leadingNumber[2].trim(), houseNumber: leadingNumber[1] };
  }

  return { street: normalized, houseNumber: null };
}

/**
 * Etiqueta corta estilo Google a partir de un resultado Nominatim con addressdetails.
 */
function uniqueCatalogStreet(road) {
  const text = String(road || '')
    .replace(/\b[a-zA-Z]\.?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length < 3) return null;
  const hits = searchStreetCatalog(text, 6);
  return hits.length === 1 ? hits[0] : null;
}

function completeStreetTitle(road, house) {
  const street = uniqueCatalogStreet(road);
  const base = street
    ? street.fullLabel
    : applyStreetNameExpansions(String(road || '').trim());
  const number = String(house || '').trim();
  if (!base) return number;
  if (!number || new RegExp(`\\b${number}\\b`).test(base)) return base;
  return `${base} ${number}`;
}

/**
 * Etiqueta corta estilo Google a partir de un resultado Nominatim con addressdetails.
 */
function formatNominatimDisplayLabel(mapped) {
  const addr = mapped?.address || {};
  const road = addr.road || addr.pedestrian || addr.footway || addr.residential || '';
  const house = addr.house_number || '';
  const poiName = addr.amenity || addr.shop || addr.building || addr.tourism || '';

  let title = '';
  if (road && house) {
    title = completeStreetTitle(road, house);
  } else if (road) {
    title = completeStreetTitle(road, '');
  } else if (poiName) {
    title = poiName;
  } else {
    title = formatAddressSuggestion(mapped?.formattedAddress || '').title;
  }

  const locality = addr.suburb || addr.neighbourhood || addr.quarter || addr.city_district || '';
  const city = addr.city || addr.town || 'Salta';
  const subtitleParts = [];
  if (locality && !locality.toLowerCase().includes('salta')) subtitleParts.push(locality);
  if (city) subtitleParts.push(city);
  const subtitle = subtitleParts.join(', ');
  const full = subtitle ? `${title}, ${subtitle}` : title;

  return { title, subtitle, full };
}

/**
 * Si el usuario escribió altura pero Nominatim solo devolvió la calle, la agregamos al título.
 */
function applyQueryHouseNumberToLabel(label, query) {
  const queryNum = pickPrimaryHouseNumber(query);
  if (queryNum == null || !label) return label;

  const title = String(label.title || '').trim();
  if (!title || /\b\d{1,5}\b/.test(title)) return label;

  const { street } = parseStreetHouseFromQuery(query);
  const streetTokens = tokenizeAddress(street);
  const titleTokens = new Set(tokenizeAddress(title));
  const hasStreetMatch = streetTokens.length === 0
    || streetTokens.some((token) => titleTokens.has(token));

  if (!hasStreetMatch) return label;

  const enrichedTitle = `${title} ${queryNum}`.trim();
  const full = label.subtitle ? `${enrichedTitle}, ${label.subtitle}` : enrichedTitle;
  return {
    title: enrichedTitle,
    subtitle: label.subtitle,
    full,
  };
}

function formatNominatimLabelForQuery(mapped, query) {
  const base = formatNominatimDisplayLabel(mapped);
  return applyQueryHouseNumberToLabel(base, query);
}

const INTERSECTION_POI_BLOCK_RE = /\b(shopping|hospital|terminal|axion|ypf|shell|supermercado|hiper|libertad|anonima|estacion\s+de\s+servicio)\b/i;

/**
 * Detecta direcciones tipo "Calle A y Calle B" (intersección / esquina).
 * @returns {{ street1: string, street2: string } | null}
 */
function parseStreetIntersection(value) {
  const raw = sanitizeAddressInput(value);
  if (!raw) return null;

  const normalized = normalizeAddressPhrase(raw) || raw;
  const cleaned = normalized
    .replace(/,?\s*salta(?:\s+capital)?(?:\s*,?\s*argentina)?\s*$/i, '')
    .trim();

  const match = cleaned.match(/^(.+?)\s+y\s+(.+)$/i);
  if (!match) return null;

  const street1 = sanitizeAddressInput(match[1]);
  const street2 = sanitizeAddressInput(match[2]);
  if (!street1 || !street2 || street1.length < 2 || street2.length < 2) return null;

  const combined = `${street1} ${street2}`;
  if (INTERSECTION_POI_BLOCK_RE.test(combined)) return null;
  if (looksLikeSaltaKnownPoi(cleaned)) return null;
  if (pickPrimaryHouseNumber(street1) != null || pickPrimaryHouseNumber(street2) != null) return null;

  return { street1, street2 };
}

function intersectionStreetTokens(name) {
  return normalizeForMatch(name)
    .split(' ')
    .filter((token) => (
      token.length >= 4
      && !GENERIC_ADDRESS_TOKENS.has(token)
      && !HONORIFIC_TOKENS.has(token)
      && !['esquina', 'entre'].includes(token)
    ));
}

/**
 * Bolívar solo existe como Calle Gral. Simón Bolívar: se completa solo.
 * Belgrano tiene varias: queda Avenida Belgrano, que no agrega otro nombre.
 */
function preferredIntersectionStreet(typed) {
  const streets = searchStreetCatalog(typed, 8);
  const typedTokens = intersectionStreetTokens(typed);
  if (!streets.length || !typedTokens.length) return String(typed || '').trim();
  const extraNames = (street) => street.tokens.filter((token) => (
    !typedTokens.includes(token)
    && !HONORIFIC_TOKENS.has(token)
    && token.length >= 4
  ));
  const faithful = streets.filter((street) => extraNames(street).length === 0);
  if (faithful.length === 1 || streets.length === 1) return (faithful[0] || streets[0]).fullLabel;
  if (faithful.length > 1) return faithful[0].fullLabel;
  return String(typed || '').trim();
}

function intersectionSearchLabel(parsed) {
  if (!parsed) return '';
  return `${preferredIntersectionStreet(parsed.street1)} y ${preferredIntersectionStreet(parsed.street2)}, Salta`;
}

/** El resultado es el cruce de esas dos calles, no un local que queda sobre una de ellas. */
function intersectionHitMatches(item, street1, street2) {
  const types = Array.isArray(item?.types) ? item.types : [];
  const osmType = String(item?.osmType || '');
  const title = normalizeForMatch(item?.title || '');
  const tokensA = intersectionStreetTokens(street1);
  const tokensB = intersectionStreetTokens(street2);
  if (!tokensA.length || !tokensB.length) return false;
  const has = (tokens, text) => tokens.every((token) => text.includes(token));
  if ((types.includes('intersection') || osmType === 'intersection') && has(tokensA, normalizeForMatch(`${item?.title} ${item?.address}`)) && has(tokensB, normalizeForMatch(`${item?.title} ${item?.address}`))) {
    return true;
  }
  return has(tokensA, title) && has(tokensB, title);
}

function significantStreetTokens(text) {
  return normalizeForMatch(text)
    .replace(/\b\d{1,5}\b/g, ' ')
    .split(' ')
    .filter((token) => token.length >= 4 && !GENERIC_ADDRESS_TOKENS.has(token) && !HONORIFIC_TOKENS.has(token));
}

function abbreviatedStreetMatches(left, right) {
  const words = (value) => normalizeForMatch(value)
    .replace(/\b(?:calle|avenida|av|avda|pasaje|pje|psje|pte|presidente|dr|doctor|gral|general|cnel|coronel|tte|teniente|cap|capitan|ing|lic|prof)\b/g, ' ')
    .split(' ')
    .filter((token) => token && !['de', 'del', 'la', 'el', 'los', 'las', 'y'].includes(token));
  const align = (shorter, longer) => {
    if (!shorter.length || shorter.length > longer.length) return false;
    if (shorter[shorter.length - 1] !== longer[longer.length - 1]) return false;
    let index = 0;
    for (const word of shorter) {
      let found = false;
      while (index < longer.length) {
        const other = longer[index];
        index += 1;
        if (
          word === other
          || (word.length === 1 && other.startsWith(word))
          || (other.length === 1 && word.startsWith(other))
        ) {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  };
  const a = words(left);
  const b = words(right);
  return align(a, b) || align(b, a);
}

function initialismMatches(road, otherText) {
  const words = (value) => normalizeForMatch(value)
    .replace(/\b(?:calle|avenida|av|avda|pasaje|pje|psje)\b/g, ' ')
    .replace(/\b\d{1,5}\b/g, ' ')
    .split(' ')
    .filter((token) => token && !['de', 'del', 'la', 'el', 'los', 'las', 'y', 'salta', 'capital'].includes(token));
  const roadWords = words(road);
  const queryWords = words(otherText);
  if (roadWords.length < 2 || roadWords.length !== queryWords.length) return false;
  if (!roadWords.some((word) => word.length === 1) && !queryWords.some((word) => word.length === 1)) {
    return false;
  }
  return roadWords.every((word, index) => {
    const other = queryWords[index];
    if (word === other) return true;
    if (word.length === 1 && other.startsWith(word)) return true;
    if (other.length === 1 && word.startsWith(other)) return true;
    return false;
  });
}

function sameNumberedStreet(road, otherText, houseNumber) {
  const folded = normalizeForMatch(otherText);
  if (!new RegExp(`\\b${houseNumber}\\b`).test(folded)) return false;
  if (initialismMatches(road, otherText)) return true;
  const roadTokens = [...new Set(significantStreetTokens(road))];
  const otherTokens = [...new Set(significantStreetTokens(otherText))];
  if (!roadTokens.length || !otherTokens.length) return false;
  const shared = roadTokens.filter((token) => otherTokens.includes(token));
  if (otherTokens.length >= 3) {
    const last = otherTokens[otherTokens.length - 1];
    const lastOk = roadTokens.some((token) => (
      token === last || (token.length >= 4 && last.length >= 4 && (token.startsWith(last) || last.startsWith(token)))
    ));
    if (!lastOk) return false;
  }
  if (roadTokens.length >= 2 && otherTokens.length >= 2) return shared.length >= 2;
  // "J. M. Zuviria" queda en un token. "Güemes" (6) no alcanza: hay varias calles.
  if (shared.length === 1 && shared[0].length >= 7) {
    const shorter = roadTokens.length <= otherTokens.length ? roadTokens : otherTokens;
    if (shorter.every((token) => shared.includes(token))) return true;
  }
  // Una sola calle con el mismo nombre: España tiene 6 letras y el padrón sí la tiene.
  // Güemes no entra: Paseo, Doctor A. y Martín no son la misma calle.
  if (
    roadTokens.length === 1
    && otherTokens.length === 1
    && shared.length === 1
    && shared[0].length >= 4
    && shared[0] !== 'guemes'
  ) {
    const queryType = leadingStreetType(otherText);
    const roadType = leadingStreetType(road);
    if (queryType && roadType && queryType !== roadType) return false;
    return true;
  }
  // "Avenida San Martín" es "AV GRL JOSE DE SAN MARTIN". No es Cerro ni Pasaje San Martín.
  return officialLongNameCovers(road, otherText);
}

function leadingStreetType(text) {
  const match = normalizeForMatch(text).match(/^(avenida|av|avda|pasaje|pje|psje|calle|paseo|diagonal)\b/);
  if (!match) return null;
  if (match[1] === 'av' || match[1] === 'avda') return 'avenida';
  if (match[1] === 'pje' || match[1] === 'psje') return 'pasaje';
  return match[1];
}

function streetNameCore(text) {
  return normalizeForMatch(text)
    .replace(/^(avenida|av|avda|pasaje|pje|psje|calle|paseo|diagonal)\s+/, '')
    .replace(/\b(gral|general|grl|dr|dra|doctor|don|dna|cnel|coronel|tte|teniente|cap|capitan|ing|lic|prof)\b/g, ' ')
    .replace(/\b(salta|capital|argentina)\b/g, ' ')
    .replace(/\b\d{1,5}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** El padrón alarga el nombre con un grado y un nombre de pila. El tipo de vía tiene que coincidir. */
function officialLongNameCovers(road, otherText) {
  const queryType = leadingStreetType(otherText);
  const roadType = leadingStreetType(road);
  if (!queryType || queryType !== roadType) return false;
  if (!/\b(gral|general|grl|dr|doctor|don|cnel|coronel|ing|lic|prof)\b/.test(normalizeForMatch(road))) {
    return false;
  }
  const queryCore = streetNameCore(otherText);
  const roadCore = streetNameCore(road);
  const queryWords = queryCore.split(' ').filter(Boolean);
  if (queryWords.length < 2 || !roadCore.endsWith(queryCore)) return false;
  const extra = roadCore.slice(0, roadCore.length - queryCore.length).trim();
  const extraWords = extra.split(' ').filter((token) => token && !['de', 'del', 'la', 'el', 'los', 'las'].includes(token));
  return extraWords.length <= 1;
}

function isBareStreetAddress(item, roadText) {
  const roadTokens = significantStreetTokens(roadText);
  const titleTokens = significantStreetTokens(
    `${item?.title || ''} ${item?.address || ''} ${item?.formattedAddress || ''}`,
  );
  if (!roadTokens.length || !titleTokens.length) return false;
  return titleTokens.every((token) => roadTokens.includes(token));
}

function metersBetweenPoints(a, b) {
  const lat1 = Number(a?.lat);
  const lng1 = Number(a?.lng);
  const lat2 = Number(b?.lat);
  const lng2 = Number(b?.lng);
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return Infinity;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

/** Un local a esta distancia corrige la puerta. Más lejos es la otra punta de la calle. */
const DOOR_CORRECTION_METERS = 700;

/**
 * La altura oficial no se corre a un pin de calle que quedó en la otra punta.
 * Un local de esa misma puerta, a menos de 700 m, sí corrige la altura.
 * No mezcla homónimas (Güemes con Adolfo Güemes).
 */
function alignStreetNumberPins(items, query) {
  const houseNumber = pickPrimaryHouseNumber(query);
  if (houseNumber == null) return items || [];
  const list = (items || []).map((item) => ({ ...item }));
  const anchors = list.filter((item) => {
    const lat = Number(item?.lat);
    const lng = Number(item?.lng);
    return !String(item?.placeId || '').startsWith('georef:')
      && Number.isFinite(lat)
      && Number.isFinite(lng)
      && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001);
  });
  if (!anchors.length) return list;

  for (const item of list) {
    if (!String(item?.placeId || '').startsWith('georef:')) continue;
    const road = `${item.title || ''} ${item.address || ''} ${item.subtitle || ''}`;
    const matches = anchors.filter((anchor) => sameNumberedStreet(
      road,
      `${anchor.title || ''} ${anchor.subtitle || ''} ${anchor.address || ''} ${anchor.formattedAddress || ''}`,
      houseNumber,
    ));
    if (!matches.length) continue;
    const places = matches.filter((anchor) => !isBareStreetAddress(anchor, road));
    const bare = matches.filter((anchor) => isBareStreetAddress(anchor, road));
    const placeSpread = places.some((anchor) => metersBetweenPoints(places[0], anchor) > 150);
    if (places.length && !placeSpread) {
      const gap = metersBetweenPoints(item, places[0]);
      if (gap > 150 && gap <= DOOR_CORRECTION_METERS) {
        const lat = Number(places[0].lat);
        const lng = Number(places[0].lng);
        item.lat = lat;
        item.lng = lng;
        item.placeId = `georef:${lat.toFixed(7)},${lng.toFixed(7)}`;
      }
    }
    for (const anchor of bare) {
      if (metersBetweenPoints(anchor, item) <= 150) continue;
      anchor.lat = Number(item.lat);
      anchor.lng = Number(item.lng);
    }
  }
  return list;
}

module.exports = {
  sanitizeAddressInput,
  stripAddressCourtesy,
  normalizeAddressPhrase,
  buildAddressSearchQueries,
  getCatalogAddressVariants,
  searchStreetCatalog,
  catalogStreetForShortQuery,
  abbreviatedStreetMatches,
  scoreCandidateAgainstQuery,
  formatAutocompleteInput,
  formatAddressSuggestion,
  formatNominatimDisplayLabel,
  formatNominatimLabelForQuery,
  applyQueryHouseNumberToLabel,
  parseStreetHouseFromQuery,
  pickPrimaryHouseNumber,
  dateStreetDoor,
  isParcelAddress,
  parcelPlaceAgrees,
  parcelHitScore,
  parcelLookupText,
  placeLabelMatchesQuery,
  labelsAreOneStreet,
  expandAbbreviatedStreetQueries,
  parseStreetIntersection,
  preferredIntersectionStreet,
  intersectionSearchLabel,
  intersectionHitMatches,
  alignStreetNumberPins,
  sameNumberedStreet,
  isVagueLocalityAddress,
  formatIntersectionLabelFromQuery,
  applyStreetNameExpansions,
  ensureStreetCatalog,
};

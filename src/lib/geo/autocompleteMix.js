const { cachedPoiMatches } = require('../../../shared/geo/placesBudget');
const { hasUsableGeoPoint } = require('../../../shared/geo/mapConfig');

function isSavedSuggestion(item) {
  const id = String(item?.placeId || '');
  return id.startsWith('saved:') || id.startsWith('pinned:');
}

function canOfferPlace(item) {
  if (hasUsableGeoPoint(item?.lat, item?.lng)) return true;
  const id = String(item?.placeId || '');
  return id.startsWith('google:') || id.startsWith('street:');
}

/** Una dirección guardada no alcanza: hace falta un lugar de caché, calle o Google que nombre lo escrito. */
function placeAlreadyAnswers(results, query, intersectionOk = () => true) {
  return (results || []).some((item) => {
    if (!item || isSavedSuggestion(item)) return false;
    if (!canOfferPlace(item)) return false;
    if (!intersectionOk(item)) return false;
    const blob = `${item.title || ''} ${item.subtitle || ''} ${item.address || ''} ${item.formattedAddress || ''}`;
    return cachedPoiMatches(blob, query);
  });
}

/** Lo guardado queda primero. Caché y Google completan la lista, sin pisarse. */
function mixSavedAndPlaces(current, incoming, limit, merge) {
  const saved = (current || []).filter(isSavedSuggestion);
  const rest = (current || []).filter((item) => item && !isSavedSuggestion(item));
  return merge(saved, [...rest, ...(incoming || [])], limit);
}

module.exports = {
  isSavedSuggestion,
  placeAlreadyAnswers,
  mixSavedAndPlaces,
};

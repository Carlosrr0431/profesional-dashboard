const { mergePlaceSuggestions } = require('../../src/lib/frequentPickups');
const { mixSavedAndPlaces, placeAlreadyAnswers } = require('../../src/lib/geo/autocompleteMix');

const saved = {
  placeId: 'saved:1',
  title: 'tipal la poma 80',
  subtitle: 'Salta',
  lat: -24.79,
  lng: -65.45,
};

const club = {
  placeId: 'google:club-tipal',
  title: 'Club De Campo El Tipal',
  subtitle: 'San Lorenzo, Salta',
  lat: -24.73,
  lng: -65.48,
};

describe('buscador de direcciones guardadas y lugares', () => {
  it('una dirección guardada no corta la búsqueda de Google', () => {
    expect(placeAlreadyAnswers([saved], 'el tipal')).toBe(false);
    expect(placeAlreadyAnswers([saved], 'tipal')).toBe(false);
  });

  it('un lugar de caché o Google que nombra lo escrito sí alcanza', () => {
    expect(placeAlreadyAnswers([saved, club], 'el tipal')).toBe(true);
    expect(placeAlreadyAnswers([club], 'tipal')).toBe(true);
  });

  it('deja la dirección guardada y el lugar de Google en la misma lista', () => {
    const mixed = mixSavedAndPlaces(
      [saved],
      [club],
      6,
      mergePlaceSuggestions,
    );
    expect(mixed.map((item) => item.title)).toEqual([
      'tipal la poma 80',
      'Club De Campo El Tipal',
    ]);
  });

  it('no pierde la caché cuando también llega Google', () => {
    const cached = { ...club, placeId: 'google:cache-tipal' };
    const mixed = mixSavedAndPlaces(
      [saved, cached],
      [club],
      6,
      mergePlaceSuggestions,
    );
    expect(mixed[0].title).toBe('tipal la poma 80');
    expect(mixed.some((item) => item.title === 'Club De Campo El Tipal')).toBe(true);
  });
});

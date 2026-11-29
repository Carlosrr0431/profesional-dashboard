const {
  pickPrimaryHouseNumber,
  searchStreetCatalog,
  parcelPlaceAgrees,
  parcelHitScore,
} = require('../../shared/salta-address');
const { streetNamesAgreeForProjection, projectHeightOnAnchors } = require('../../shared/geo/georef');
const { instantStreetSuggestions } = require('../../shared/geo/nominatim');

describe('altura de calles con número en el nombre', () => {
  it('el 10 de "10 de Octubre 265" es la calle y el 265 es la puerta', () => {
    expect(pickPrimaryHouseNumber('10 de Octubre 265')).toBe(265);
    expect(pickPrimaryHouseNumber('10 de Octubre')).toBeNull();
    expect(pickPrimaryHouseNumber('12 de Octubre 687')).toBe(687);
    expect(pickPrimaryHouseNumber('Caseros 2545')).toBe(2545);
    expect(pickPrimaryHouseNumber('Calle Gabriel Gomez Recio 649')).toBe(649);
  });

  it('manzana y lote no se tratan como altura de calle', () => {
    expect(pickPrimaryHouseNumber('SIGLO XXI MZA 356 LOTE 7')).toBeNull();
    expect(parcelPlaceAgrees('SIGLO XXI MZA 356 LOTE 7', 'Barrio Siglo XXI, Salta')).toBe(true);
    expect(parcelPlaceAgrees('SIGLO XXI MZA 356 LOTE 7', 'Los Manzanares 7, Salta')).toBe(false);
    expect(parcelHitScore('Zoom B Siglo XXI, Salta')).toBeGreaterThanOrEqual(2);
    expect(parcelHitScore('Universidad Siglo 21, Avenida Belgrano, Salta')).toBeLessThan(2);
  });

  it('no ofrece 12 de Octubre ni otra puerta cuando se escribe 10 de Octubre 265', () => {
    const streets = searchStreetCatalog('10 de Octubre 265', 6).map((street) => street.fullLabel);
    expect(streets.some((label) => /10 de octubre/i.test(label))).toBe(true);
    expect(streets.some((label) => /12 de octubre/i.test(label))).toBe(false);

    const suggestions = instantStreetSuggestions('10 de octubre 265', 6);
    const titles = suggestions.map((item) => item.title);
    expect(titles.some((title) => /10 de octubre 265/i.test(title))).toBe(true);
    expect(titles.some((title) => /12 de octubre/i.test(title))).toBe(false);
    expect(titles.some((title) => /\b38\b/.test(title))).toBe(false);
  });

  it('proyecta Recio Gómez si el padrón nombra la altura y no trae punto', () => {
    expect(streetNamesAgreeForProjection('Calle Gabriel Gomez Recio 649', 'RECIO GOMEZ')).toBe(true);
    expect(streetNamesAgreeForProjection('Caseros 2545', 'CASEROS')).toBe(false);
    const point = projectHeightOnAnchors(649, [
      { height: 600, lat: -24.80, lng: -65.42 },
      { height: 700, lat: -24.81, lng: -65.43 },
    ]);
    expect(point.lat).toBeCloseTo(-24.8049, 3);
    expect(point.lng).toBeCloseTo(-65.4249, 3);
  });
});

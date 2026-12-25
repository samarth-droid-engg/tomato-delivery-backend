export const uuid = { type: 'string', format: 'uuid' };
export const point = {
  type: 'object', required: ['lat', 'lng'],
  properties: { lat: { type: 'number', minimum: -85, maximum: 85 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
};
export const idParams = (...names) => ({
  type: 'object', required: names, properties: Object.fromEntries(names.map((n) => [n, uuid])),
});
export const secured = [{ bearer: [] }];

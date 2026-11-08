const test = require('node:test');
const assert = require('node:assert/strict');
const { mapTrackInterval, trackHistoryUrl } = require('../src/helpers/mapTrack');
const createPlugin = require('../plugin');

test('plugin settings expose a positive integer interval matching the client fallback', () => {
  const { schema } = createPlugin({});
  const setting = schema.properties.mapTrackInterval;
  assert.equal(setting.type, 'integer');
  assert.equal(setting.minimum, 1);
  assert.equal(setting.default, mapTrackInterval(undefined));
});

test('map track intervals accept positive whole seconds including one second', () => {
  [1, 10, 300, 3600].forEach((value) => assert.equal(mapTrackInterval(value), value));
});

test('missing or invalid map intervals retain the five-minute default', () => {
  [undefined, null, 0, -1, 0.5, NaN, Infinity, '1', true, {}, Number.MAX_VALUE]
    .forEach((value) => assert.equal(mapTrackInterval(value), 300));
});

test('track requests use the configured interval without changing the history window', () => {
  const from = '2026-01-01T12:00:00.000Z';
  const now = Date.parse('2026-01-01T13:00:00.001Z');
  [1, 10, 300].forEach((interval) => {
    const query = new URL(trackHistoryUrl(from, interval, now), 'http://localhost').searchParams;
    assert.equal(query.get('duration'), '3601');
    assert.equal(query.get('paths'), 'navigation.position');
    assert.equal(query.get('resolution'), String(interval));
  });
});

test('track requests fall back safely for absent or invalid saved settings', () => {
  const from = '2026-01-01T12:00:00.000Z';
  [undefined, 0, 'invalid'].forEach((interval) => {
    const query = new URL(trackHistoryUrl(from, interval, Date.parse(from)), 'http://localhost').searchParams;
    assert.equal(query.get('resolution'), '300');
  });
});

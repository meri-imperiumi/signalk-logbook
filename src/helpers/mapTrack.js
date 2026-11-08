const DEFAULT_MAP_TRACK_INTERVAL = 300;

function mapTrackInterval(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : DEFAULT_MAP_TRACK_INTERVAL;
}

function trackHistoryUrl(from, interval, now = Date.now()) {
  const duration = Math.ceil((now - Date.parse(from)) / 1000);
  return `/signalk/v2/api/history/values?duration=${duration}&paths=navigation.position&resolution=${mapTrackInterval(interval)}`;
}

module.exports = { DEFAULT_MAP_TRACK_INTERVAL, mapTrackInterval, trackHistoryUrl };

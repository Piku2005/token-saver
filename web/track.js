/* Friend-gap maths for the no-internet tracker. Pure functions, tested with node. */
(function (root) {
  var R = 6371000;
  function rad(d) { return d * Math.PI / 180; }

  /** Straight-line distance in metres. */
  function haversine(a, b) {
    var dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  /** Compass bearing from a to b, 0..360. */
  function bearing(a, b) {
    var y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    var x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  /**
   * Estimate the gap to the friend.
   * st = tracker state from the phone: { now, odoKm, avgKmh, me:{lat,lon,head}, p:{lat,lon,avg,kmh,odoKm,t,got} }
   * Gap along the road = friend's trip distance (moved on by their average speed since the message)
   *                      minus my trip distance. Positive = friend ahead.
   */
  function estimate(st) {
    if (!st || !st.p) return null;
    var p = st.p, now = st.now;
    var age = Math.max(0, (now - (p.t || p.got)) / 1000); // seconds since friend's fix
    var ageCapped = Math.min(age, 30 * 60);                 // don't extrapolate beyond 30 min
    var speed = p.avg > 0 ? p.avg : (p.kmh || 0);           // km/h
    var movedKm = speed * ageCapped / 3600;
    var friendKm = p.odoKm + movedKm;
    var gapKm = friendKm - st.odoKm;
    var out = {
      gapKm: gapKm,
      ahead: gapKm > 0.05 ? 'friend' : gapKm < -0.05 ? 'me' : 'together',
      ageSec: age,
      movedKm: movedKm,
      friendSpeed: speed,
      stale: age > 20 * 60
    };
    if (st.me && p.lat && p.lon) {
      out.straightKm = haversine(st.me, p) / 1000;
      out.bearing = bearing(st.me, p);
    }
    // time gap: how long until I reach where the friend is now (at my average speed)
    if (gapKm > 0 && st.avgKmh > 3) out.minutesBehind = gapKm / st.avgKmh * 60;
    if (gapKm < 0 && speed > 3) out.minutesAhead = -gapKm / speed * 60;
    return out;
  }

  function sayGap(e) {
    if (!e) return 'No message from your friend yet';
    var km = Math.abs(e.gapKm);
    var d = km < 1 ? Math.round(km * 1000 / 50) * 50 + ' metres' : km.toFixed(1) + ' kilometres';
    if (e.ahead === 'together') return 'Your friend is right with you';
    return e.ahead === 'friend' ? 'Friend about ' + d + ' ahead' : 'Friend about ' + d + ' behind';
  }

  var api = { haversine: haversine, bearing: bearing, estimate: estimate, sayGap: sayGap };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BKTrack = api;
})(this);

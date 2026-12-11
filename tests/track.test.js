const T = require('../web/track.js');
const assert = require('assert');
// LPU to Chandigarh straight-line approx 140 km? check known pair: Delhi (28.6139,77.2090) - Chandigarh (30.7333,76.7794) ≈ 238 km
let d = T.haversine({lat:28.6139,lon:77.2090},{lat:30.7333,lon:76.7794})/1000;
assert(Math.abs(d-238) < 5, d);
// 1 degree latitude ≈ 111.2 km
assert(Math.abs(T.haversine({lat:32,lon:76},{lat:33,lon:76})/1000-111.2) < 0.5);
// bearing north / east
assert(Math.abs(T.bearing({lat:32,lon:76},{lat:33,lon:76})) < 0.01);
assert(Math.abs(T.bearing({lat:32,lon:76},{lat:32,lon:77})-90) < 1);
const now = 1_000_000_000_000;
// friend reported 5 min ago at 40.0 km trip, avg 40 km/h; I'm at 38.0 km -> friend now ~43.33 -> gap 5.33 ahead
let e = T.estimate({now, odoKm:38, avgKmh:36, me:{lat:32,lon:76}, p:{lat:32.01,lon:76,avg:40,kmh:45,odoKm:40,t:now-300000,got:now-290000}});
assert(Math.abs(e.gapKm-5.333)<0.01, e.gapKm); assert.equal(e.ahead,'friend');
assert(Math.abs(e.minutesBehind - 5.333/36*60)<0.01);
assert.equal(T.sayGap(e),'Friend about 5.3 kilometres ahead');
// friend behind
e = T.estimate({now, odoKm:50, avgKmh:40, p:{lat:0,lon:0,avg:30,odoKm:47,t:now-120000}});
assert(Math.abs(e.gapKm-(47+1-50))<1e-9); assert.equal(e.ahead,'me'); assert.equal(T.sayGap(e),'Friend about 2.0 kilometres behind');
// small gap in metres, together
e = T.estimate({now, odoKm:10, avgKmh:40, p:{avg:0,kmh:0,odoKm:10.4,t:now}});
assert.equal(T.sayGap(e),'Friend about 400 metres ahead');
e = T.estimate({now, odoKm:10, avgKmh:40, p:{avg:0,odoKm:10.02,t:now}});
assert.equal(e.ahead,'together');
// extrapolation capped at 30 min and marked stale
e = T.estimate({now, odoKm:0, avgKmh:0, p:{avg:60,odoKm:0,t:now-3*3600e3}});
assert(Math.abs(e.gapKm-30)<1e-9); assert(e.stale);
assert.equal(T.estimate({now}), null);
console.log('all tracker maths tests pass');

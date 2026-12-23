const { test } = require('node:test');
const assert = require('node:assert/strict');
const { bestRoute } = require('../dist/dispatch/routes');
const { searchPolicy } = require('../dist/dispatch/pressure');

const stops = ['a','b'].flatMap(order=>['PICKUP','DROPOFF'].map(kind=>({order,kind})));
const road = (...positions) => positions.map(x=>positions.map(y=>Math.abs(x-y)*960));

test('four shared alternatives, deterministic winner and bounded detour for both customers',()=>{
  // At 5 m/s and the default road factor one unit is four minutes.
  const matrix = road(0,1,4,2,5);
  const best = bestRoute(stops,matrix,5,300,60,60);
  assert.equal(best.key,'a/PICKUP,b/PICKUP,a/DROPOFF,b/DROPOFF');
  assert.equal(best.seconds,23*60);
  assert.equal(best.extra,120);
  assert.equal(bestRoute(stops,matrix,5,119,60,60),null);
  assert.equal(bestRoute(stops,road(0,1,4,2,-3),5,300,60,60),null);
  const promised = stops.map((s,i)=>i===1 ? {...s,deadline:1079} : s);
  assert.equal(bestRoute(promised,matrix,5,300,60,60),null);
});

test('completed pickups cannot be reintroduced and equivalent routes break ties by order ID',()=>{
  const best = bestRoute(stops.slice(1),road(0,4,2,5),5);
  assert.equal(best.key,'b/PICKUP,a/DROPOFF,b/DROPOFF');
  const tied = road(0,0,0,0,0);
  assert.equal(bestRoute(stops,tied,5).key,bestRoute([...stops].reverse(),tied,5).key);
});

test('surge and retry search radii respect both policy and the configured service boundary',()=>{
  assert.equal(searchPolicy(2,2,false,5000).radius,3000);
  assert.equal(searchPolicy(2,1,false,5000).radius,5000);
  assert.equal(searchPolicy(1,1,true,5000).reason,'RETRY');
  assert.equal(searchPolicy(8,0,false,1500).radius,1500);
  assert.equal(searchPolicy(8,0,false,8000).radius,5000);
});

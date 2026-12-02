import assert from 'node:assert/strict';
import {route,views,viewKey} from '../assets/harbor/route.ts';
import {galleryWaypoints,servicePassage} from '../assets/harbor/market-route.ts';
import {walkable,deckHeight} from '../assets/harbor/walkable.ts';
for(const [label,[x,z]] of Object.entries(views))assert.ok(walkable(x,z),'Camera outside walking surface: '+label);
const bindings=Object.keys(views).map((_,i)=>viewKey(i));
assert.ok(bindings.every(Boolean)&&new Set(bindings).size===bindings.length);
assert.ok(!bindings.includes('KeyJ'),'The automatic tour needs its own shortcut');
function checkPath(points,label){
 for(let i=1;i<points.length;i++){
  const [x,z]=points[i-1],[xx,zz]=points[i],steps=Math.ceil(Math.hypot(xx-x,zz-z)*25);
  for(let j=0;j<=steps;j++){const u=j/steps;assert.ok(walkable(x+(xx-x)*u,z+(zz-z)*u),label+' blocked on leg '+i+' at '+u);}
 }
}
checkPath(route,'Harbor circuit');
// The last crossbeam supports the safety rail at the far edge of the deck.
checkPath(galleryWaypoints.slice(0,-1).map(([x,,z])=>[x,z]),'Pump access gallery');

assert.ok(deckHeight(18.3,7.52)>3);
assert.equal(deckHeight(26.6,7.52),0);

assert.ok(deckHeight(-23.40,-33.40)>4.4);
assert.equal(deckHeight(-15.35,-31.61),0);

assert.ok(deckHeight(-17.27,-37.05)>4.4);
assert.ok(deckHeight(-17.92,-34.87)>3.0);

const serviceCenter=servicePassage.map(([a,b])=>a.map((v,i)=>(v+b[i])*.5));
// Leave room for the player footprint at the interior edge of the landing.
const innerStop=serviceCenter[1].map((v,i)=>v+.72*(serviceCenter[2][i]-v));
checkPath([galleryWaypoints.at(-1),...serviceCenter.slice(0,-1),innerStop].map(([x,,z])=>[x,z]),'Pump hall service entry');
for(let i=1;i<serviceCenter.length;i++){
 const a=serviceCenter[i-1],b=serviceCenter[i];
 for(let j=1;j<=12;j++){
  const [x,y,z]=a.map((v,k)=>v+(b[k]-v)*j/12);
  assert.ok(Math.abs(deckHeight(x,z)-y)<.12,'Service ramp height diverges from the tread');
 }
}

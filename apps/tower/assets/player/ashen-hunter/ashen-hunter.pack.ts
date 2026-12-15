import {definePack} from '@forgeax/engine/pack/source';
import {ok} from '@forgeax/engine/types';
import {packageId,publish} from './publish.mjs';

export {packageId,publish} from './publish.mjs';
export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  name: 'Astral Clocktower / Ashen Hunter',
  build: () => ok(publish().assets),
});

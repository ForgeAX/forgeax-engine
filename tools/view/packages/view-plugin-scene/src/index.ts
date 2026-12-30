export * from './identity.ts';
export * from './environment-override.ts';
export { default as frontendPlugin } from './frontend.ts';

import frontendPlugin from './frontend.ts';
import * as identity from './identity.ts';

export default { ...identity, frontendPlugin };

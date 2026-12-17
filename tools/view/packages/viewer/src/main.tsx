import { mountViewApplication } from './application';
import { createBrowserFrontendPlatform } from '@forgeax/engine-devkit/host/platform';

mountViewApplication(createBrowserFrontendPlatform());

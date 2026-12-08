import { describe } from 'vitest';
import { registerTsrFeedbackCases } from './tsr-feedback-cases.fixture';

// Chromium runs the complete compute feedback matrix. Dawn owns the raster path.
if (process.env.FORGEAX_CI_CORE_VALIDATION !== '1') registerTsrFeedbackCases();

describe('raster TSR', () => registerTsrFeedbackCases(undefined, 'raster'));

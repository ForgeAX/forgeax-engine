/**
 * Consumer-only SSR M0 admission.
 *
 * This module consumes detached producer receipts. It owns no capture,
 * device, graph, or recovery handle and therefore cannot repair a missing
 * producer. A complete receipt set is the only route to an admitted result.
 */
import { err, ok } from '@forgeax/engine-types';
import { R32FLOAT_MIP_SAMPLED_RENDER_PROFILE, R32FLOAT_RENDER_PROBE_STAGES, validateR32FloatReceipt, } from '@forgeax/engine-types/internal/rhi';
function definedProps(source) { const out = {}; for (const k in source)
    if (source[k] !== undefined)
        out[k] = source[k]; return out; }
export const SSR_FORMAT_PROFILE = 'r32float-mip-sampled-storage';
export const SSR_FORMAT_STAGES = Object.freeze([
    'texture-create',
    'mip-view',
    'sampled-storage-bind-group',
    'pipeline-bind',
    'finish',
    'submit',
    'completion',
    'readback',
]);
const ZERO_WORK = Object.freeze({
    attachmentCount: 0,
    passCount: 0,
    bindingCount: 0,
    resourceCount: 0,
    historyCount: 0,
    temporalDemand: 0,
});
const ADMITTED_WORK = Object.freeze({
    attachmentCount: 1,
    passCount: 1,
    bindingCount: 1,
    resourceCount: 1,
    historyCount: 0,
    temporalDemand: 0,
});
const ZERO_BUDGET = Object.freeze({
    probeExecutions: 0,
    resetCount: 0,
    rebuildCount: 0,
});
const ADMITTED_BUDGET = Object.freeze({
    probeExecutions: 1,
    resetCount: 0,
    rebuildCount: 0,
});
function identityFieldMismatch(expected, actual) {
    for (const field of ['sourceHead', 'sourceTree', 'lockSha256', 'buildSha256']) {
        if (expected[field] !== actual[field])
            return field;
    }
    return undefined;
}
function blocked(identity, failure, generation = 0) {
    return Object.freeze({
        status: 'fallback-only',
        identity,
        generation,
        work: ZERO_WORK,
        budget: ZERO_BUDGET,
        failure,
    });
}
function failure(code, owner, hint, detail = {}) {
    const action = recoveryActionFor(code);
    return Object.freeze({
        code,
        expected: 'all producer, format, and temporal receipts share one admitted identity',
        hint,
        detail: Object.freeze({ owner, action, ...detail }),
    });
}
function recoveryActionFor(code) {
    return code === 'ssr-reflection-fallback-unavailable' || code === 'ssr-receipt-identity-mismatch'
        ? 'rebuild'
        : 'retry';
}
function receiptFailure(input, receipt, owner) {
    const field = identityFieldMismatch(input.identity, receipt.identity);
    if (field === undefined)
        return undefined;
    return blocked(input.identity, failure('ssr-receipt-identity-mismatch', owner, 'rebuild the owner receipt for this identity', {
        identityField: field,
    }));
}
const isNonNegInt = (n) => Number.isInteger(n) && n >= 0;
function validFallback(receipt) {
    return (receipt !== undefined &&
        receipt.candidateVisible === false &&
        Number.isFinite(receipt.coverage) &&
        receipt.coverage >= 0 &&
        receipt.coverage <= 1 &&
        (receipt.sourceKey === undefined || receipt.sourceKey.length > 0) &&
        (receipt.extent === undefined ||
            (receipt.extent.length === 3 &&
                receipt.extent.every((value) => Number.isFinite(value) && value > 0))) &&
        isNonNegInt(receipt.sourceGeneration) &&
        isNonNegInt(receipt.projectionGeneration) &&
        isNonNegInt(receipt.deviceGeneration) &&
        receipt.brdfSignature === 'standard-pbr-ibl-v1' &&
        (((receipt.source === 'probe' || receipt.source === 'skylight') &&
            (receipt.state === 'active' || receipt.state === 'lkg')) ||
            (receipt.source === 'neutral' && receipt.state === 'neutral')));
}
function validFormat(receipt) {
    if ((receipt?.profile !== SSR_FORMAT_PROFILE &&
        receipt?.profile !== R32FLOAT_MIP_SAMPLED_RENDER_PROFILE) ||
        receipt.verdict !== 'admitted' ||
        receipt.evidence !== 'real' ||
        !isNonNegInt(receipt.deviceGeneration)) {
        return false;
    }
    const stages = receipt.profile === R32FLOAT_MIP_SAMPLED_RENDER_PROFILE
        ? R32FLOAT_RENDER_PROBE_STAGES
        : SSR_FORMAT_STAGES;
    if (!stages.every((stage) => receipt.stages.some((entry) => entry.stage === stage && entry.verdict === 'admitted'))) {
        return false;
    }
    return validateR32FloatReceipt(receipt).ok;
}
function validTemporal(receipt) {
    return receipt?.successfulSubmit === true && isNonNegInt(receipt.generation);
}
export function admitSsrM0(input) {
    const block = (code, owner, hint, generation = 0, detail) => blocked(input.identity, failure(code, owner, hint, detail), generation);
    const checkReceipt = (receipt, owner, code, invalidHint, valid, generation) => receipt === undefined
        ? undefined
        : (receiptFailure(input, receipt, owner) ??
            (valid(receipt) ? undefined : block(code, owner, invalidHint, generation)));
    if (!input.requested)
        return block('ssr-not-requested', 'consumer', 'request SSR before evaluating M0 admission');
    const fallback = input.reflectionFallback;
    if (fallback === undefined)
        return block('ssr-reflection-fallback-unavailable', 'producer', 'use LKG, Skylight, or neutral');
    const gen = fallback.projectionGeneration;
    const fallbackErr = checkReceipt(fallback, 'producer', 'ssr-reflection-fallback-unavailable', 'inspect and rebuild the producer receipt', validFallback, gen);
    if (fallbackErr !== undefined)
        return fallbackErr;
    if (input.format === undefined)
        return block('ssr-format-unavailable', 'format', 'probe the exact format profile for this device', gen);
    const formatErr = checkReceipt(input.format, 'format', 'ssr-format-unavailable', 'complete the full r32float profile probe', validFormat, gen);
    if (formatErr !== undefined)
        return formatErr;
    // Prior submitted history is optional for fresh spatial SSR. If supplied,
    // its identity and validity still obey the temporal owner's contract.
    const temporalErr = checkReceipt(input.temporal, 'temporal', 'ssr-temporal-unavailable', 'inspect and rebuild the temporal receipt', validTemporal, gen);
    if (temporalErr !== undefined)
        return temporalErr;
    if (input.previousGeneration !== undefined && input.previousGeneration !== gen)
        return block('ssr-receipt-stale', 'consumer', 'discard stale completion and reinspect the owners', gen, { generation: gen });
    return Object.freeze({
        status: 'admitted',
        identity: input.identity,
        generation: gen,
        work: ADMITTED_WORK,
        budget: ADMITTED_BUDGET,
    });
}
/**
 * Joins the live owner projections at the renderer boundary. The only casts
 * here add the host identity to receipts that otherwise remain canonical RHI
 * or ReflectionProbe PODs; no producer fact is copied or renamed.
 */
export function projectSsrDependencies(input) {
    const identity = input.identity;
    const reflectionFallback = identity === undefined || input.reflectionFallback?.identity === undefined
        ? undefined
        : input.reflectionFallback;
    const format = identity === undefined || input.format === undefined
        ? undefined
        : { ...input.format, identity };
    const temporal = identity === undefined || input.temporal === undefined
        ? undefined
        : { identity, ...input.temporal };
    const admission = identity === undefined
        ? blocked(undefined, failure(input.requested ? 'ssr-receipt-identity-mismatch' : 'ssr-not-requested', 'consumer', input.requested
            ? 'bind the exact source, tree, lock, and build identity before admission'
            : 'request SSR before evaluating M0 admission', input.requested ? { identityField: 'sourceHead' } : {}))
        : admitSsrM0(definedProps({
            requested: input.requested,
            identity,
            reflectionFallback,
            format,
            temporal,
            previousGeneration: input.previousGeneration,
        }));
    return Object.freeze({
        status: admission.status,
        identity,
        requested: input.requested,
        reflectionFallback: input.reflectionFallback,
        format,
        temporal,
        admission,
        work: admission.work,
        budget: admission.budget,
        failure: admission.failure,
    });
}
export function zeroSsrAdmissionWork() {
    return ZERO_WORK;
}
/**
 * Projects the admission decision into the existing temporal reset seam.
 * Admission never creates temporal history; only a changed committed
 * producer generation can request a reset through the coordinator.
 */
export function resolveSsrAdmissionGeneration(previousGeneration, nextGeneration) {
    return {
        changed: previousGeneration !== undefined &&
            nextGeneration !== undefined &&
            previousGeneration !== nextGeneration,
        generation: nextGeneration,
    };
}
// The material borrows the shared Hi-Z and color history. It owns no raster
// attachment or separate trace/composition pass; shared producers have their own roster.
const INLINE_SPATIAL_WORK = Object.freeze({
    ...ZERO_WORK,
    bindingCount: 2,
});
const ADMITTED_SPATIAL_WORK = Object.freeze({
    attachmentCount: 3,
    passCount: 4,
    bindingCount: 4,
    resourceCount: 3,
    historyCount: 0,
    temporalDemand: 0,
});
function configError(field, value, range) {
    const left = range.minInclusive ? '[' : '(';
    const right = range.maxInclusive ? ']' : ')';
    return Object.freeze({
        code: 'ssr-config-invalid',
        expected: `finite ${field} in ${left}${range.min}, ${range.max}${right}`,
        hint: `set ${field} to a finite value inside the reported range before retrying`,
        detail: Object.freeze({ field, value, range: Object.freeze(range) }),
    });
}
function checkRange(field, value, range) {
    const below = range.minInclusive ? value < range.min : value <= range.min;
    const above = range.maxInclusive ? value > range.max : value >= range.max;
    return !Number.isFinite(value) || below || above ? configError(field, value, range) : undefined;
}
/** Validate one schema-derived component value against the active view. */
export function validateScreenSpaceReflection(config, input) {
    const viewRange = input.viewRange;
    const maxDistRange = {
        min: 0,
        minInclusive: false,
        max: viewRange,
        maxInclusive: true,
    };
    if (!Number.isFinite(viewRange) || viewRange <= 0) {
        return err(configError('maxDistance', config.maxDistance, maxDistRange));
    }
    const failure = checkRange('maxDistance', config.maxDistance, maxDistRange) ??
        checkRange('thickness', config.thickness, {
            min: 0,
            minInclusive: false,
            max: config.maxDistance,
            maxInclusive: true,
        }) ??
        checkRange('maxRoughness', config.maxRoughness, {
            min: 0,
            minInclusive: true,
            max: 1,
            maxInclusive: true,
        });
    if (failure !== undefined)
        return err(failure);
    return ok(Object.freeze({
        maxDistance: config.maxDistance,
        thickness: config.thickness,
        maxRoughness: config.maxRoughness,
    }));
}
const SPATIAL_RECOVERY = {
    'forward-direct-output': 'disable directOutput on the Standard profile',
    'forward-prepass-disabled': 'enable forwardPrepass on the Standard profile',
    'lane-unsupported': 'select a perspective clustered or deferred Standard lane',
    'projection-unsupported': 'select a perspective clustered or deferred Standard lane',
    'reflection-fallback-unavailable': 'repair the submitted reflection fallback owner receipt',
    'temporal-unavailable': 'submit the matching temporal-v1 producer receipt',
    'recovery-unavailable': 'complete device and producer recovery before retrying',
};
const SCENE_INPUT_REQUIREMENT = Object.freeze({
    'no-renderable': 'at least one drawn renderable',
    'no-receiver': 'at least one opaque Standard receiver in the view',
    'writer-without-reflection-outputs': 'every Forward material writes the reflection surface, response and fallback attachments (Standard surface), or a device that admits the inline Forward trace',
    'writer-not-gbuffer': 'every selected opaque Deferred writer has a G-buffer pass',
    unreported: 'complete Standard scene/material/fallback inputs',
});
/** Bounded actual facts of a scene-input failure: what withheld the inputs, if reported. */
function withheldFacts(withheld) {
    if (withheld === undefined)
        return { sceneInputs: false };
    const { reason, renderableIndex, entityKey, materialShader, surfaceModel } = withheld;
    return Object.fromEntries(Object.entries({
        sceneInputs: false,
        withheld: reason,
        renderableIndex,
        entityKey,
        materialShader,
        surfaceModel,
    }).filter((entry) => entry[1] !== undefined));
}
function rejectSpatial(lane, viewRange, reason, required, actual) {
    const recovery = SPATIAL_RECOVERY[reason] ??
        'restore the required scene, capability, or format input before retrying';
    const failure = Object.freeze({
        code: 'ssr-unavailable',
        expected: 'SSR spatial admission has a complete Standard input and capability set',
        hint: recovery,
        detail: Object.freeze({
            lane,
            reason,
            required: Object.freeze([...required]),
            actual: Object.freeze({ ...actual }),
            recovery,
        }),
    });
    return Object.freeze({
        status: 'fallback-only',
        lane,
        config: undefined,
        viewRange,
        work: ZERO_WORK,
        failure,
    });
}
/** The admission of a view that does not request SSR. */
export function notRequestedSsrAdmission(lane, viewRange) {
    return Object.freeze({
        status: 'not-requested',
        lane,
        config: undefined,
        viewRange,
        work: ZERO_WORK,
    });
}
/**
 * Admit the active camera's schema-derived component into the M1 spatial
 * path. No graph/resource handle crosses this boundary.
 */
function admitSsrCapabilities(environment, viewRange) {
    if (environment.lane === 'forward') {
        return rejectSpatial(environment.lane, viewRange, 'capability-unavailable', ['Forward inline SSR'], { inline: false });
    }
    const cap = environment.capabilities;
    const rasterAttachments = 3;
    const raster = cap.r32floatSampledRender === true &&
        (cap.maxColorAttachments ?? 0) >= rasterAttachments &&
        (cap.maxSampledTexturesPerShaderStage ?? 0) >= 7;
    if (((!cap.compute || !cap.storageTexture) && !raster) || !cap.rgba16floatRenderable) {
        return rejectSpatial(environment.lane, viewRange, 'capability-unavailable', [
            `compute+storageTexture or qualified raster (MRT>=${rasterAttachments}, sampled textures>=7)`,
            'rgba16floatRenderable',
        ], {
            compute: cap.compute,
            storageTexture: cap.storageTexture,
            rgba16floatRenderable: cap.rgba16floatRenderable,
            maxColorAttachments: cap.maxColorAttachments ?? 0,
            maxSampledTexturesPerShaderStage: cap.maxSampledTexturesPerShaderStage ?? 0,
        });
    }
    if (!cap.r32floatSampledStorage && !raster) {
        return rejectSpatial(environment.lane, viewRange, 'format-unavailable', ['r32float sampled and storage mip chain'], { r32floatSampledStorage: false });
    }
    return undefined;
}
const SUPPORTED_SSR_LANES = new Set([
    'clustered',
    'deferred',
    'forward',
    'cpu-webgl2',
]);
function checkSpatialPreconditions(camera, env, viewRange) {
    const reject = (reason, required, actual) => rejectSpatial(env.lane, viewRange, reason, required, actual);
    if (env.lane === 'forward' && env.directOutput === true)
        return reject('forward-direct-output', ['HDR Forward scene color'], { directOutput: true });
    if (env.lane === 'forward' && env.forwardPrepass === false)
        return reject('forward-prepass-disabled', ['Forward depth prepass'], { forwardPrepass: false });
    if (!env.inline && env.m0.status !== 'admitted')
        return reject('reflection-fallback-unavailable', ['admitted M0 dependency receipt'], {
            m0: false,
        });
    if (!SUPPORTED_SSR_LANES.has(env.lane))
        return reject('lane-unsupported', ['Forward, clustered or Deferred Standard lane'], {
            lane: env.lane,
        });
    if (camera.projection !== 'perspective')
        return reject('projection-unsupported', ['perspective camera'], {
            projection: camera.projection,
        });
    if (!env.sceneInputs) {
        const withheld = env.sceneInputWithheld;
        return reject('scene-input-unavailable', [SCENE_INPUT_REQUIREMENT[withheld?.reason ?? 'unreported']], withheldFacts(withheld));
    }
    if (!env.inline && !env.temporal)
        return reject('temporal-unavailable', ['temporal-v1'], { temporal: false });
    if (!env.inline && !env.reflectionFallback)
        return reject('reflection-fallback-unavailable', ['submitted BRDF-projected fallback'], {
            reflectionFallback: false,
        });
    if (env.recovery === false)
        return reject('recovery-unavailable', ['ready device and owners'], { recovery: false });
    return env.inline ? undefined : admitSsrCapabilities(env, viewRange);
}
export function admitSsrSpatial(input) {
    const { camera, environment } = input;
    const viewRange = camera.far - camera.near;
    const config = camera.screenSpaceReflection;
    if (config === undefined)
        return notRequestedSsrAdmission(environment.lane, viewRange);
    const valid = validateScreenSpaceReflection(config, { viewRange });
    if (!valid.ok) {
        return Object.freeze({
            status: 'fallback-only',
            lane: environment.lane,
            config,
            viewRange,
            work: ZERO_WORK,
            failure: valid.error,
        });
    }
    const precondition = checkSpatialPreconditions(camera, environment, viewRange);
    if (precondition !== undefined)
        return precondition;
    return Object.freeze({
        status: 'admitted',
        lane: environment.lane,
        config: valid.value,
        viewRange,
        work: environment.inline ? INLINE_SPATIAL_WORK : ADMITTED_SPATIAL_WORK,
        ...(environment.inline ? { inline: true } : {}),
    });
}
function finiteColor(value) {
    return value.length === 3 && value.every(Number.isFinite);
}
function invalid(field, expected) {
    return err({
        code: 'ssr-composition-input-invalid',
        expected,
        hint: 'preserve linear HDR and the bounded SSR confidence before composing',
        detail: Object.freeze({ field }),
    });
}
/**
 * Apply the M0 reflection replacement contract without owning an SSR pass.
 *
 * `c=0` returns the base Standard specular lobe. `c=1` replaces only that
 * lobe with the same-source screen contribution, subtracting the committed
 * environment contribution once. Depth-pyramid traversal, history and graph wiring
 * remain owned by the parent SSR feature.
 */
export function composeSsrReflection(input) {
    if (!Number.isFinite(input.c) || input.c < 0 || input.c > 1) {
        return invalid('c', 'a finite confidence in the inclusive range 0..1');
    }
    for (const [field, value] of [
        ['baseSpecular', input.baseSpecular],
        ['screenSpecular', input.screenSpecular],
        ['fallbackSpecular', input.fallbackSpecular],
    ]) {
        if (!finiteColor(value)) {
            return invalid(field, 'three finite linear HDR RGB channels');
        }
    }
    const c = input.c;
    return ok(Object.freeze([
        input.baseSpecular[0] + c * (input.screenSpecular[0] - input.fallbackSpecular[0]),
        input.baseSpecular[1] + c * (input.screenSpecular[1] - input.fallbackSpecular[1]),
        input.baseSpecular[2] + c * (input.screenSpecular[2] - input.fallbackSpecular[2]),
    ]));
}

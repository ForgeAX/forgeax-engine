export type PostProcessErrorCode = keyof typeof POST_PROCESS_POLICY;
export interface PostProcessPreviouslyRegisteredDetail {
  readonly id: string;
}
export interface PostProcessNotFoundDetail {
  readonly id: string;
}
export type FullscreenInputNotFoundDetail = Readonly<Record<'readsKey' | 'passName', string>>;
export interface SsaoRadiusNonPositiveDetail {
  readonly paramName: string;
  readonly value: number;
}
export interface SsaoBiasNegativeDetail {
  readonly paramName: string;
  readonly value: number;
}
export type PostProcessParamsSizeMismatchDetail = Readonly<
  Record<'byteSize' | 'actualLength', number>
>;
export type PostProcessParamsUpdateSizeMismatchDetail = Readonly<
  Record<'byteSize' | 'actualLength', number>
>;
interface PostProcessErrorDetailMap {
  readonly 'ssao-parameter-invalid': { readonly paramName: string; readonly value: unknown };
  readonly 'post-process-already-registered': PostProcessPreviouslyRegisteredDetail;
  readonly 'post-process-not-found': PostProcessNotFoundDetail;
  readonly 'fullscreen-input-not-found': FullscreenInputNotFoundDetail;
  readonly 'ssao-radius-non-positive': SsaoRadiusNonPositiveDetail;
  readonly 'ssao-bias-negative': SsaoBiasNegativeDetail;
  readonly 'params-size-mismatch': PostProcessParamsSizeMismatchDetail;
  readonly 'params-update-size-mismatch': PostProcessParamsUpdateSizeMismatchDetail;
}
export type PostProcessErrorDetailFor<C extends PostProcessErrorCode> =
  PostProcessErrorDetailMap[C];
const POST_PROCESS_POLICY = {
  'post-process-already-registered': {
    expected: 'each post-process id is registered at most once',
    hint: (detail) =>
      `post-process id '${(detail as PostProcessPreviouslyRegisteredDetail).id}' is already ` +
      'registered; same-id re-register is forbidden. Pick a distinct id ' +
      '(engine builtins use the forgeax:: prefix; user passes use <package>::<id>).',
  },
  'post-process-not-found': {
    expected: 'typed fullscreen plan references a registered post-process id',
    hint: (detail) =>
      `no post-process is registered for id '${(detail as PostProcessNotFoundDetail).id}'. ` +
      'For Engine-owned effects, rebuild the shader manifest with that Engine entry enabled. ' +
      `For custom effects, register '${(detail as PostProcessNotFoundDetail).id}' with the feature host ({source, reads?}), ` +
      'then reference it from a typed fullscreen RenderFeaturePlan.',
  },
  'fullscreen-input-not-found': {
    expected: 'reads key must be a graph-declared colorTarget with TEXTURE_BINDING',
    hint: (detail) => {
      const d = detail as FullscreenInputNotFoundDetail;
      return (
        `fullscreen pass '${d.passName}' references reads key '${d.readsKey}' but that key is not ` +
        `declared as a graph color target, or the target is not sampleable as a texture. ` +
        `First declare graph color target '${d.readsKey}' with its format and size ` +
        `(or check spelling) before the typed fullscreen pass '${d.passName}' reads it. ` +
        `If '${d.readsKey}' is a depth target, ensure it has TEXTURE_BINDING usage (0x04) ` +
        `and is declared via graph.addColorTarget. Consider switching pipeline if your pipeline does not expose a sampleable depth target.`
      );
    },
  },
  'ssao-parameter-invalid': {
    expected:
      'valid AO method, quality, finite non-negative thickness/exponent/intensity, falloff in [0, 1] and resolutionScale in [0.25, 1]',
    hint: () =>
      'Use the reported parameter name to correct the Standard ambient occlusion options. Choose ssao or gtao on the project. Set enabled to false in the project or camera to disable AO.',
  },
  'ssao-radius-non-positive': {
    expected: 'SSAO radius must be > 0',
    hint: (detail) => {
      const d = detail as SsaoRadiusNonPositiveDetail;
      return (
        `SSAO parameter '${d.paramName}' is ${d.value}, must be greater than 0. ` +
        `Set AmbientOcclusion.${d.paramName} or ambientOcclusion.${d.paramName} to a positive value (default 2 meters). Set enabled to false to disable AO.`
      );
    },
  },
  'ssao-bias-negative': {
    expected: 'SSAO bias must be >= 0',
    hint: (detail) => {
      const d = detail as SsaoBiasNegativeDetail;
      return (
        `SSAO parameter '${d.paramName}' is ${d.value}, must be >= 0. ` +
        `Set AmbientOcclusion.${d.paramName} or ambientOcclusion.${d.paramName} to a non-negative value (default 3). Set enabled to false to disable AO.`
      );
    },
  },
  'params-size-mismatch': {
    expected: 'params.byteSize >= 16 and defaultValue.length === byteSize',
    hint: (detail) => {
      const d = detail as PostProcessParamsSizeMismatchDetail;
      return (
        `params.byteSize is ${d.byteSize} but defaultValue.length is ${d.actualLength}. ` +
        'The UBO byteSize must be >= 16 B and defaultValue.length must equal byteSize. ' +
        'Pass a defaultValue Uint8Array whose .length matches byteSize exactly.'
      );
    },
  },
  'params-update-size-mismatch': {
    expected: 'PostProcessParams.data byteLength === registered params.byteSize',
    hint: (detail) => {
      const d = detail as PostProcessParamsUpdateSizeMismatchDetail;
      return (
        `PostProcessParams.data byteLength is ${d.actualLength} but the registered ` +
        `params.byteSize is ${d.byteSize}. The per-frame data-driven write must match ` +
        'the registered byteSize exactly; check the PostProcessParams.data you assign each frame.'
      );
    },
  },
} satisfies Record<
  string,
  {
    readonly expected: string;
    readonly hint: (detail: unknown) => string;
  }
>;
class PostProcessErrorClass<C extends PostProcessErrorCode> extends Error {
  readonly code: C;
  readonly expected: string;
  readonly hint: string;
  readonly detail: PostProcessErrorDetailFor<C>;
  constructor(args: { code: C; detail: PostProcessErrorDetailFor<C> }) {
    const policy = POST_PROCESS_POLICY[args.code],
      hint = policy.hint(args.detail);
    super(`post-process: ${args.code} (${hint})`);
    this.name = 'PostProcessError';
    this.code = args.code;
    this.expected = policy.expected;
    this.hint = hint;
    this.detail = args.detail;
  }
}
type PostProcessErrorVariant<C extends PostProcessErrorCode> = PostProcessErrorClass<C> & {
  readonly code: C;
  readonly detail: PostProcessErrorDetailFor<C>;
};
interface PostProcessErrorConstructor {
  new <C extends PostProcessErrorCode>(args: {
    code: C;
    detail: PostProcessErrorDetailFor<C>;
  }): PostProcessErrorVariant<C>;
  readonly prototype: PostProcessErrorClass<PostProcessErrorCode>;
}
export type PostProcessError = {
  [C in PostProcessErrorCode]: PostProcessErrorVariant<C>;
}[PostProcessErrorCode];
export const PostProcessError: PostProcessErrorConstructor = PostProcessErrorClass;

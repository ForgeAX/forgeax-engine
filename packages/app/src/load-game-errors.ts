import {
  DomainError,
  type ErrorFields,
  type ErrorGuidance,
  errorGuidanceTables,
} from '@forgeax/engine-types';

export interface LoadGameDetailModuleNotFound {
  readonly slug: string;
}

export interface LoadGameDetailInvalidFormat {
  readonly exportKeys: string[];
}

export interface LoadGameDetailImportFailed {
  readonly cause: unknown;
}

interface LoadGameDetailByCode {
  'module-not-found': LoadGameDetailModuleNotFound;
  'invalid-format': LoadGameDetailInvalidFormat;
  'import-failed': LoadGameDetailImportFailed;
}

export type LoadGameErrorCode = keyof typeof loadGameErrorPolicy;
export type LoadGameErrorDetailFor<C extends LoadGameErrorCode> = LoadGameDetailByCode[C];
export type LoadGameErrorDetail = LoadGameErrorDetailFor<LoadGameErrorCode>;

class LoadGameErrorClass<C extends LoadGameErrorCode = LoadGameErrorCode> extends DomainError<
  C,
  LoadGameErrorDetailFor<C>
> {
  declare readonly detail: LoadGameErrorDetailFor<C>;

  constructor(args: ErrorFields<C, LoadGameErrorDetailFor<C>>) {
    super('LoadGameError', args.code, args.expected, args.hint, args.detail);
  }
}

export type LoadGameError = { [C in LoadGameErrorCode]: LoadGameErrorClass<C> }[LoadGameErrorCode];
export const LoadGameError = LoadGameErrorClass;

const loadGameErrorPolicy = {
  'module-not-found': {
    expected:
      'resolver should return a module with a native Cordis default export for the given slug',
    hint: 'verify the game slug matches an existing template directory; check the resolver import path for typos',
  },
  'invalid-format': {
    expected: 'resolved module must default-export a Cordis function, class, or object plugin',
    hint: 'default-export one plugin and let the Host mount it into App.pluginContext',
  },
  'import-failed': {
    expected:
      'resolver should complete without throwing; import path, network, and build errors are forwarded here',
    hint: 'inspect detail.cause for the original error (network failure, build error, dynamic import timeout, etc.)',
  },
} satisfies Record<keyof LoadGameDetailByCode, ErrorGuidance>;

export const { expected: LOAD_GAME_EXPECTED, hints: LOAD_GAME_ERROR_HINTS } =
  errorGuidanceTables(loadGameErrorPolicy);

export function isLoadGameError(err: unknown): err is LoadGameError {
  return err instanceof LoadGameErrorClass;
}

export function makeLoadGameError<C extends LoadGameErrorCode>(
  code: C,
  detail: LoadGameErrorDetailFor<C>,
): LoadGameErrorClass<C> {
  return new LoadGameError({
    code,
    expected: LOAD_GAME_EXPECTED[code],
    hint: LOAD_GAME_ERROR_HINTS[code],
    detail,
  });
}

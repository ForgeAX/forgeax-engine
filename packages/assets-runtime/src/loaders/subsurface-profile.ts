import {
  type AssetDecoderContribution,
  type AssetKind,
  err,
  ok,
  type SubsurfaceProfileAsset,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';

export const subsurfaceProfileContribution: AssetDecoderContribution<
  SubsurfaceProfileAsset,
  'subsurface-profile'
> = {
  kind: { kind: 'subsurface-profile' } as AssetKind<SubsurfaceProfileAsset, 'subsurface-profile'>,
  consumer: 'Surface materials',
  decoder: {
    async decode({ envelope }) {
      const profile = envelope.payload as unknown as SubsurfaceProfileAsset;
      return profile?.kind === 'subsurface-profile' && subsurfaceProfileShape(profile)
        ? ok(profile)
        : err({
            code: 'asset-package-invalid',
            expected: 'a finite RGB tissue profile',
            hint: 'recook the profile in millimetres',
            detail: { guid: envelope.guid, reason: 'invalid subsurface profile' },
          });
    },
  },
};

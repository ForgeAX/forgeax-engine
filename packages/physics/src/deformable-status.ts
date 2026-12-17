/** Why an enabled `Deformable` entity is not being simulated. Closed; handle every member. */
export type DeformableError =
  | {
      readonly code: 'deformable-conflict';
      readonly entity: number;
      /** The component that cannot share an entity with `Deformable`, or with the other pose. */
      readonly with: 'RigidBody' | 'Cloth+Flesh';
    }
  | {
      readonly code: 'deformable-asset-unavailable';
      readonly entity: number;
      readonly kind: 'cloth' | 'flesh';
    }
  | { readonly code: 'deformable-transform-invalid'; readonly entity: number }
  | {
      readonly code: 'deformable-instance-invalid';
      readonly entity: number;
      readonly field:
        | 'gravityScale'
        | 'volumeFactor'
        | 'stiffnessScale'
        | 'dampingScale'
        | 'windScale';
    }
  | {
      readonly code: 'deformable-create-failed';
      readonly entity: number;
      readonly reason: string;
    };

export type DeformableErrorCode = DeformableError['code'];

/** Per-entity outcome of the last physics sync. Absent for entities without an enabled `Deformable`. */
export type DeformableStatus =
  | { readonly state: 'simulating' }
  | { readonly state: 'failed'; readonly error: DeformableError };

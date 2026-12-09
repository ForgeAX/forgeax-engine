# `@forgeax/app-xr-lab`

Vendor-neutral OpenXR 1.1 ECS reference lab uniting four progressive academic and industry XR benchmarks on ForgeaX ECS + Rapier3D + `@forgeax/engine-xr`:

1. **Asymmetric Optical Calibration Room + Khronos `HelloXR`**: validates asymmetric Reverse-Z projection, stereo polarity, eye isolation, and `XR_MOBILE_FORWARD_PROFILE`.
2. **UNC *Virtual Pit* (1:1 Physical Scale + Rapier3D Drop)**: validates 1:1 physical meter scale (`10m` pit shaft, `0.30m x 3.2m` wooden plank) and real Rapier3D rigid-body fall/collision.
3. **ISO 9241-9 *3D Fitts' Law* + Spatial UI Acuity Board**: validates 6DoF controller aim-ray hit-testing against `XrUiPanel` (`compositor-quad` vs `world-mesh` Snellen charts) and records ISO 9241-9 throughput (`bits/s`).
4. **Bowman *3DUI / First Steps* Workbench**: validates parabolic teleportation, head-pivot comfort snap-turn, direct grip grab/throw with release velocity estimation, and tactile haptic pulses.

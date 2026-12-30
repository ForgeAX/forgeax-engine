---
name: forgeax-engine-shader-optimization
description: >-
  Optimize ForgeAX generated WGSL. Use when investigating shader cost, uniform
  bounds, material flags, redundant samples, variants, or GPU regressions in
  the engine. Verify the selected program, pixels, and timing.
---

# ForgeAX shader optimization

[Simplified Chinese](SKILL.zh-CN.md)

Start from a draw that a game submits. Record the change you expect in the final
program and one input that would make the optimization wrong.

## Locate the work

1. Use [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) to locate the pass, draw,
   pipeline, entry point, overrides, bind groups, uniform bytes and render size.
   Save the selected WGSL before editing. Record host, backend, quality, build,
   camera, motion and target device. A template can contain inactive code.
2. Scan the captured program, then look for sibling generators and passes.
   Run these from the repository root with an existing capture outside the tree.

   ```sh
   audit=skills/forgeax-engine-shader-optimization/scripts/audit.mjs
   node "$audit" "$CAPTURE/draw-1.wgsl" > "$CAPTURE/draw-audit.json"
   node "$audit" packages > "$CAPTURE/source-audit.json"
   node --test skills/forgeax-engine-shader-optimization/scripts/__tests__/audit.test.mjs
   ```

   The [scanner](scripts/audit.mjs) reports source hashes, lines and lexical
   candidates. It recognizes direct uniform reads, material bit tests, some
   costly operands of `select` and `enable` directives after declarations.
   Validate the final module with the target compiler. Inspect aliases, helper
   calls, generated strings, conversions and actual control flow separately. Repeated draws can use
   one program. Counts establish neither executed instructions nor duration.
3. Trace each hit backwards through the emitted expression, generator, program
   selection, invalidation and every writer. Check scene buffers, compact draws,
   instance batches, custom surfaces, companion passes and mixed-material compute.
   Identify the earliest owner that knows the value for **every** invocation.

## Choose the owner

| Observation | Change to try | Counterexample to test |
|:--|:--|:--|
| Source tests pass but the shipped pass still does the old work | Use explicit template inputs that survive comment stripping. Assert that the selected branch is active in the shipped function body. Check the entry, constants and live bindings, then inspect the optimized output for the intended loads or gathers. | A comment in a raw asset can disappear before composition. Switch the same view A → B → A and check the pipeline key, fallback layout and pixels each time. |
| A feature combination silently falls back | Inject new bindings after WGSL directives. Confirm the submitted pipeline, entry, precision and sampler together on every relevant draw. | Combine f16, shadow gathers and layered materials. Disable one at a time. A frame can succeed through a different shader. |
| A projected shadow changes reflections or misses moving receivers | Keep the scene material and its bindings when substituting the shadow term. Compare inline shadows, the screen mask and constant visibility at the same animated pose. | Include skin buffer growth, custom environment bindings and fully lit regions. A nonempty mask alone cannot establish that the receiver used it. |
| GPU post time falls while presentation slows | Use one build to isolate the processing resolution. Sum paired samples through upscale and UI per frame, then measure actual presentation without timers in alternating order. | A new pass can write and reread a target. Record attachment sizes, formats, motion, refresh and thermal state. Report the two outcomes separately. |
| Two coat maps read the same image | Reuse one sampled value only when texture, sampler, UV channel, transform, scroll and flip agree. Derive the choice from the material parent and preserve the individual slots. | Change one transform, sampler or binding and verify two reads return. Test R and G independently and retain textured specular inputs. |
| A view can omit several effects together | Derive one pipeline bit from the final packed view and binding owner. Change just that bit in a controlled comparison and check actual GPU timestamps. | An opt-in per-pixel sun, direct output or active clip plane requires the full path. Compare images at fixed quality before measuring a separate change of quality. |
| A substitution changes an unrelated pass | Put custom writes and light hooks at explicit template slots. Share the channel predicate across receivers. Compile mapped screen shadows, water scattering in both light spans, and full and compact GBuffer with and without history. | Matching a literal `clamp` or BRDF expression silently loses the hook on a rewrite. Verify coverage after custom alpha and prove the channel override changes replay pixels. |
| A field only needs an input bound | Normalize once in the shared uploader, after unit conversion. Keep author values intact. Test negative, endpoint, HDR, missing and disabled inputs in every layout. | A sampled roughness product, an interpolated normal or a denominator after arithmetic needs a local guard. Preserve sentinel values, signs and per-consumer ranges. |
| A flag is fixed for a program | Derive code from the existing parent material, shading model, texture slots or pass key. Reuse it across instances. Include real structural changes in invalidation and batching. | A shared visibility table can mix materials. A texture binding can be a placeholder. Toggle the input and switch back to check reuse. |
| Common draws share many default flags | Compare one common recipe plus one general recipe with the current key space. Count built variants, cache entries, first compile time and bytes. | Independent flag permutations multiply cost. Vary alpha, mirroring, vertex color, fog, output encoding and explicit overrides. |
| A sample or derivative survives an unused feature | Remove the sample, address calculation and unused basis together when the layout proves absence. Check normal vs height maps and shared texture channels. | `select` can evaluate both operands. Preserve derivative uniformity across discard and divergent control flow, tangent handedness and degenerate geometry. |
| A trace is disabled by a view uniform | If the pass owner can prove that no consumer can trace, specialize that case. Check the optimized program for history and depth reads, then time the real pass. | Distinguish a missing slot from a temporarily invalid history. Test a camera cut, recovery, explicit overrides and alternative reflection sources. |
| Only some opaque draws follow a pass switch | Derive the shader declaration and pipeline flag from one program interface. Cover ordinary, skinned, layered and authored surfaces with the same lighting. | Inspect every draw in a captured pass. Add a local light, replace it with a second directional light, then restore the initial view. Compare pixels, pipeline keys and GPU timestamps. Check raw WGSL, reload and recovery separately. |
| Light loops, shadows or reflections dominate | Separate directional work from the local-light loop. Specialize stable pass features such as filter shape or absent local lights. Keep individual light data dynamic. | A zero trip count alone says little about register pressure. Compare zero, one and many lights, shadow transitions, reflection inputs and a changing scene. |
| Direct and indirect terms repeat a split-sum fit | Compute only energy for direct compensation when scale plus bias equals energy. Check the equality on the GPU, including grazing inputs. Share the base DFG across indirect branches. Compare a single early fit with a late fit after shadow traversal. Check live ranges, indirect-only pixels and interleaved GPU timings. | Clearcoat can have a different normal or roughness. A LUT, a fitted function and an authored override may have different meanings. |
| A custom program uses the stock lighting model | Derive the uniform layout from the compiled material recipe. Inspect the same words in the GPU binding on cold and restored materials. | A custom key alone says nothing about the layout. Transmission defaults read as F0 can turn neutral reflections blue. |
| A pass key says local captures are absent | Confirm empty scene bindings and per-view planar IDs. Inspect both lookup guards in the packaged shader and compare the same moving frames with the full path. | An authored probe can be pending. Unknown bindings need the complete path. Build tools can strip comment markers even when a source test passes. |
| Replacing four raw shadow loads with a gather | Check the actual depth view and sampler layout on the target backend. Use a non-filtering sampler for raw WebGPU depth gathers. Test borders, layers, gradients and transitions. | A filtering color sampler can fail pipeline validation. Comparison gathers return comparisons and lose the original depths needed for a soft receiver. |
| Baking a stationary surface field into GPU textures | Read the original material uniforms. Match color decoding before mixing, UV orientation, wrap modes and channel packing. Compare near and distant frames and time a camera move past the object. | Raw generator inputs can bypass sRGB decoding. Quantization, seams, mip filtering and object motion can change the result. Include generation time and retained bytes. |
| A flat PCF reference passes | Test a steep receiver without a blocker, then add a real caster. Inspect the projected mask and direct receiver separately. | A common receiver depth can cause false shadows. A larger constant bias can detach contact shadows. Check the per-tap plane offset and the explicit opt-out. |
| Fresnel inputs or filter widths depend only on uniforms | Prepare dielectric F0 and F90 at upload for the matching layout. Derive the mobile transition from the active first cascade and the layer resolution. | Check IOR, tinted and mapped specular, transmission, cached matrices and target resize. A spare-looking channel can select another shading model in the GBuffer. |
| Sky or probe energy appears twice | Track the input, actual bindings and final diffuse and specular sums. Blend a probe into the replaced source once. | Compare probe weights 0, 0.5 and 1 with a cube present and absent. Preserve explicit additive lights, including when the physical sky is active. |
| A physical layer brings back the whole material path | Check map residency and channels on the same draw. Select lobe code and opaque output independently. Compare a scalar reference with swapped R/G maps and with a depth-biased draw. | A missing texture can make a path look faster. Repeat the timing with restored bindings and only the static switches changed. |
| A camera term looks constant across the screen | Inspect the packed view after reflection, origin translation and volume exclusion. Compare HDR values on both sides of the entry switch. | A mirror or offset start can move the origin per pixel. Removing a solar lookup must keep distant sky lighting and any sampler still used by the selected entry. |
| A faster transport representation changes fog or lighting | Share the source term, integration inputs and resource bindings across consumers. Let the quality choice affect the stored transport and its blend. Check the CPU view constants alongside the executed shader. | Compare RGB with scalar transmittance at the same camera step. Inspect horizon and transparent pixels, explicit disable, near fade, volume depth, packed row offsets and an A→B→A switch. Count executed draws in a capture. Registered modules include unused entries. |
| A shortcut changes the image | Compare matched output first. Use `saturate` for a true unit range and inspect the target compiler output for lowering. | Forcing fully rough, dropping sky/specular terms, changing resolution or PCF taps changes quality. Keep such decisions explicit. |

For example, inspect `writeKernelMaterialUniform` (see
[Standard material inputs](../../packages/shader/README.md#standard-material-inputs)) and
the [forward input tests](../../packages/shader/src/__tests__/forward-surface-inputs.unit.test.ts).
A specular color of `[-1, 0, 2]` should upload as `[0, 0, 2]`. The bound on the
subsequent Fresnel product has different inputs and stays in the shader.

## Verify and retain the lesson

- Rebuild the shader owner and downstream consumer. Inspect the newly captured
  draw and a counterexample, including pass overrides, linked bindings and the
  fallback backend. Validate final programs with the target compiler. Check
  actual pixels on moving content at the same simulation step.
- Use [performance verification](../forgeax-engine-performance/SKILL.md) for
  warmed paired runs in both orders. Separate pass GPU timestamps, completed
  frame intervals, CPU cost and cold compilation. Keep capture/readback out of
  timing runs. Report sample counts, tails, variance, thermal state and failures.
  Stop or narrow the change on a visual regression, stale reuse or excessive
  variant growth. Label inconclusive timing explicitly.
- If shorter code runs slower, alternate the captured and candidate programs in
  one build with identical bindings. Substitute one draw family at a time, then
  one computation at a time. For a light loop test skipping its BRDF preparation
  as well as the loop. Check no lights, an empty channel mask, sky and emission.
  Alter uploaded inputs and matching pass overrides in replay. Verify a visible
  change relative to the unmodified control before comparing old and new. A
  literal substituted into WGSL can induce different compiler optimizations.
  Treat register pressure as a hypothesis until compiler or counter data shows it.
- **On every iteration**, check each new user tip or measured discovery against
  the table. Add or correct the applicable rule, its counterexample and a repeatable
  check in both language versions in the same change. Extend the scanner and its
  fixtures when a pattern is reliable. Keep hypotheses separate from confirmed
  guidance and store run logs and captures outside this skill.

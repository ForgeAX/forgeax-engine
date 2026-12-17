import { CheckList, defineFeature } from '../../lab/feature';
import { readBack, shader, webgpuDevice } from './support/gpu';

export default defineFeature({
  title: 'Timestamp query',
  catalog: 'Timestamp query',
  kind: 'probe',
  summary:
    "When the adapter exposes 'timestamp-query', a device requested with that feature accepts compute-pass timestampWrites and resolves real GPU ticks; without it, the unrequested device reports timestamp-query absent.",
  expect:
    "All checks pass: a default device does not enable 'timestamp-query' implicitly; when the adapter supports it, the enabled device resolves two ticks with end >= begin.",
  setup({ app }) {
    return {
      async checks() {
        const checks = new CheckList();
        const caps = app.renderer.inspect().capabilities;
        checks.ok(
          'lab renderer reports timestamp capability as data',
          typeof caps.timestampQuery === 'boolean',
          `timestampQuery=${caps.timestampQuery} period=${caps.timestampPeriodNanoseconds}`,
        );

        const plain = await webgpuDevice(checks);
        if (plain === undefined) return checks.items;
        const hasTimestampByDefault = plain.device.features.has('timestamp-query');
        const adapterSupportsTimestamp = plain.adapterFeatures.has('timestamp-query');
        plain.device.destroy();
        checks.equal('default device omits timestamp-query', hasTimestampByDefault, false);

        if (!adapterSupportsTimestamp) {
          checks.ok('adapter lacks timestamp-query; default omission is verified', true);
          return checks.items;
        }
        const timed = await webgpuDevice(checks, ['timestamp-query']);
        if (timed === undefined) return checks.items;
        const { device } = timed;
        try {
          checks.equal(
            'enabled device exposes timestamp-query feature',
            device.features.has('timestamp-query'),
            true,
          );
          const module = await shader(checks, device, '@compute @workgroup_size(1) fn probe() {}');
          if (module === undefined) return checks.items;
          const pipeline = device.createComputePipeline({
            layout: 'auto',
            compute: { module, entryPoint: 'probe' },
          });
          const querySet = device.createQuerySet({ type: 'timestamp', count: 2 });
          const resolve = device.createBuffer({
            size: 256,
            usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
          });
          const readback = device.createBuffer({
            size: 256,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          const encoder = device.createCommandEncoder({ label: 'lab-timestamp' });
          const pass = encoder.beginComputePass({
            timestampWrites: {
              querySet,
              beginningOfPassWriteIndex: 0,
              endOfPassWriteIndex: 1,
            },
          });
          pass.setPipeline(pipeline);
          pass.dispatchWorkgroups(64);
          pass.end();
          encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
          encoder.copyBufferToBuffer(resolve, 0, readback, 0, 16);
          device.queue.submit([encoder.finish()]);
          const bytes = await readBack(device, readback, 16);
          querySet.destroy();
          resolve.destroy();
          readback.destroy();
          if (typeof bytes === 'string') return checks.ok('timestamp readback', false, bytes).items;
          const [begin, end] = new BigUint64Array(bytes);
          checks.ok(
            'resolved ticks are ordered (end >= begin, begin > 0)',
            begin !== undefined && end !== undefined && begin > 0n && end >= begin,
            `begin=${begin} end=${end}`,
          );
        } finally {
          device.destroy();
        }
        return checks.items;
      },
    };
  },
});

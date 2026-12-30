import { expect, it } from 'vitest';
import {
  WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST,
  WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST,
  WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX,
  WGSL_DYNAMIC_GI_SC_SELECT_BUCKET,
  WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
} from '../kernel/post-and-features-wgsl.js';

it.each([false, true])('admits only whole SC pages (radiosity=%s)', async (radiosity) => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Surface Cache scheduling requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    const buffer = (words: number, usage: number = GPUBufferUsage.STORAGE) =>
      device.createBuffer({
        size: words * 4,
        usage: usage | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
    const params = buffer(156, GPUBufferUsage.UNIFORM);
    const scene = buffer(8, GPUBufferUsage.UNIFORM);
    const cards = buffer(24);
    const pages = buffer(3 * 16);
    const state = buffer(3 * 8);
    const context = buffer(25);
    const list = buffer(2);
    const tiles = buffer(12 * 4);
    const pageArgs = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT);
    const tileArgs = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT);
    const stage = async (code: string, buffers: GPUBuffer[], indirect?: GPUBuffer) => {
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: device.createShaderModule({ code }), entryPoint: 'cs_main' },
      });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      return (encoder: GPUCommandEncoder) => {
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        if (indirect) pass.dispatchWorkgroupsIndirect(indirect, 0);
        else pass.dispatchWorkgroups(1);
        pass.end();
      };
    };
    const inputs = [params, scene, cards, pages, state, context];
    const stages = await Promise.all([
      stage(WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX, [context, pageArgs, tileArgs, scene]),
      stage(WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST, inputs, tileArgs),
      stage(WGSL_DYNAMIC_GI_SC_SELECT_BUCKET, [params, context]),
      stage(WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST, [...inputs, list, pageArgs], tileArgs),
      stage(
        WGSL_DYNAMIC_GI_SC_SPLICE_TILES,
        [params, pages, list, context, tiles, tileArgs],
        pageArgs,
      ),
    ]);
    // Two equal-priority 2x2 pages and an uncaptured page. Never assume atomic append order.
    const data = new Uint32Array(3 * 16);
    for (let i = 0; i < 3; i++) {
      data[16 * i + 3] = 2 | (2 << 16);
      data[16 * i + 12] = i;
    }
    data[2 * 16 + 14] = 4; // SC_PAGE_FLAG_UNCAPTURED
    // Direct/radiosity frames, packed high-resolution feedback and history, packed epochs.
    const initial = [2, 3, 0x160007, 0x90009];
    device.queue.writeBuffer(scene, 0, Uint32Array.of(1, 1, 3, 4096));
    device.queue.writeBuffer(pages, 0, data);
    // A second vec4 stores independent temporal indices. Keep sentinels in unused words.
    const temporal = [11, 17, 113, 127];
    const slot = [...initial, ...temporal];
    device.queue.writeBuffer(state, 0, Uint32Array.from([...slot, ...slot, ...slot]));

    const output = device.createBuffer({
      size: (28 + 8 * 4) * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    async function submit(frame: number, budget: number, capacity: number) {
      const u = new Uint32Array(156);
      u.set([frame, budget, capacity]);
      u[49] = 9; // Same lighting epoch as both histories.
      new Float32Array(u.buffer)[15] = Number(radiosity);
      device.queue.writeBuffer(params, 0, u);
      const encoder = device.createCommandEncoder();
      for (const dispatch of stages) dispatch(encoder);
      // Read back all page states, both dispatch counts, the first page, reservations and tile owners.
      encoder.copyBufferToBuffer(state, 0, output, 0, 96);
      encoder.copyBufferToBuffer(pageArgs, 0, output, 96, 4);
      encoder.copyBufferToBuffer(tileArgs, 16, output, 100, 4);
      encoder.copyBufferToBuffer(list, 0, output, 104, 4);
      encoder.copyBufferToBuffer(context, 96, output, 108, 4);
      encoder.copyBufferToBuffer(tiles, 0, output, 112, 8 * 16);
      device.queue.submit([encoder.finish()]);
      await output.mapAsync(GPUMapMode.READ);
      const words = Array.from(new Uint32Array(output.getMappedRange()));
      output.unmap();
      const page = (i: number) => words.slice(8 * i, 8 * i + 4);
      const history = (i: number) => words.slice(8 * i + 4, 8 * i + 8);
      if (data[2 * 16 + 14]) expect(history(2)).toEqual(temporal);
      if (data[2 * 16 + 14]) expect(page(2)).toEqual(initial);
      const owners = words.slice(28).filter((_, i) => i % 4 === 0);
      return {
        page,
        history,
        counts: words.slice(24, 26),
        first: words[26],
        reserved: words[27],
        owners,
      };
    }

    const partial = await submit(20, 7, 8);
    expect(partial.counts).toEqual([1, 4]);
    const admitted = partial.first ?? 2;
    expect(admitted).toBeLessThan(2);
    expect(partial.reserved).toBe(4);
    expect(partial.owners.slice(0, 4)).toEqual(Array(4).fill(admitted));
    expect(partial.page(admitted)).toEqual(
      radiosity ? [2, 20, 0x160008, 0x90009] : [20, 3, 0x160007, 0x90009],
    );
    expect(partial.page(1 - admitted)).toEqual(initial);
    expect(partial.history(1 - admitted)).toEqual(temporal);
    expect(partial.history(admitted)).toEqual(radiosity ? [11, 18, 113, 127] : [12, 17, 113, 127]);

    // An exact fit on retry must not inherit reservations or history from the rejected page.
    const retry = await submit(21, 8, 8);
    expect(retry.counts).toEqual([2, 8]);
    expect(retry.reserved).toBe(8);
    expect(retry.owners.sort()).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(retry.page(admitted)).toEqual(
      radiosity ? [2, 21, 0x160009, 0x90009] : [21, 3, 0x160007, 0x90009],
    );
    expect(retry.page(1 - admitted)).toEqual(
      radiosity ? [2, 21, 0x160008, 0x90009] : [21, 3, 0x160007, 0x90009],
    );

    // Even when the priority budget fits, the splice capacity must fit a whole page.
    const limited = await submit(22, 8, 3);
    expect(limited.counts).toEqual([0, 0]);
    // The selector must already use the physical limit. Rejecting after reservation
    // would let a lower priority page claim the last free tiles first.
    expect(limited.reserved).toBe(0);
    for (const i of [0, 1]) {
      expect(limited.page(i)).toEqual(retry.page(i));
      expect(limited.history(i)).toEqual(retry.history(i));
    }

    // The new page consumes the first bucket. The remaining three tiles cannot refresh page 1.
    data[14] = 1; // SC_PAGE_FLAG_JUST_CAPTURED
    device.queue.writeBuffer(pages, 0, data);
    const priority = await submit(23, 7, 7);
    expect(priority.counts).toEqual([1, 4]);
    expect(priority.first).toBe(0);
    expect(priority.reserved).toBe(4);
    expect(priority.page(0)).toEqual(radiosity ? [2, 23, 0x160001, 0x90009] : [23, 3, 0x160007, 9]);
    expect(priority.page(1)).toEqual(retry.page(1));
    expect(priority.history(0)).toEqual(radiosity ? [11, 0, 113, 127] : [0, 17, 113, 127]);
    expect(priority.history(1)).toEqual(retry.history(1));

    // More logical budget cannot displace the new page when storage is tighter.
    const physical = await submit(24, 8, 4);
    expect(physical.counts).toEqual([1, 4]);
    expect(physical.first).toBe(0);
    expect(physical.reserved).toBe(4);
    expect(physical.owners.slice(0, 4)).toEqual([0, 0, 0, 0]);
    expect(physical.page(1)).toEqual(priority.page(1));
    expect(physical.history(1)).toEqual(priority.history(1));

    // All three now fit the tile budget, but only two slots exist in the update list.
    data[14] = 0;
    data[2 * 16 + 14] = 0;
    device.queue.writeBuffer(pages, 0, data);
    const full = await submit(25, 12, 12);
    expect(full.counts).toEqual([2, 8]);
    expect(new Set(full.owners).size).toBe(2);
    for (const i of [0, 1, 2]) {
      if (full.owners.includes(i)) expect(full.page(i)[Number(radiosity)]).toBe(25);
      else {
        expect(full.page(i)).toEqual(physical.page(i));
        expect(full.history(i)).toEqual(physical.history(i));
      }
    }
  } finally {
    device.destroy();
  }
});

// Web-sys uses externref handles and JS views into the Rust heap. GLES uses
// GLuints and pointers into a different memory. Keep this conversion local to
// the admitted WeChat surface. All resources belong to the same GLX context.
function webGlBindings(context, module, wasm) {
  const gl = Object.create(null);
  for (const [key, fn] of Object.entries(wasm)) {
    if (key.startsWith('gl') && /[A-Z]/.test(key[2])) gl[key[2].toLowerCase() + key.slice(3)] = fn;
    else if (/^(create|delete|get|clientWait|shaderSource)/.test(key)) gl[key] = fn;
  }
  // Reuse one small block for non-reentrant scalar/vector conversions. Larger
  // transfers and nested calls are released as soon as the SDK returns.
  const scratchBytes = 4096;
  const scratch = wasm.malloc(scratchBytes);
  let busy = false;
  function temporary(size, use) {
    if (scratch && !busy && size <= scratchBytes) {
      busy = true;
      try {
        return use(scratch);
      } finally {
        busy = false;
      }
    }
    const ptr = wasm.malloc(Math.max(1, size));
    if (!ptr) throw new Error('GLX transfer allocation failed');
    try {
      return use(ptr);
    } finally {
      wasm.free(ptr);
    }
  }
  function string(text, use) {
    const size = module.lengthBytesUTF8(text) + 1;
    return temporary(size, (ptr) => {
      module.stringToUTF8(text, ptr, size);
      return use(ptr);
    });
  }
  function transfer(data, use, output = false) {
    if (data == null || typeof data === 'number') return use(data ?? 0);
    if (!ArrayBuffer.isView(data))
      throw new TypeError('GLX requires a typed buffer or a pixel buffer offset');
    return temporary(data.byteLength, (ptr) => {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      // Preserve skipped rows and padding in a readback destination, too.
      module.HEAPU8.set(bytes, ptr);
      const result = use(ptr);
      if (output) bytes.set(module.HEAPU8.subarray(ptr, ptr + bytes.length));
      return result;
    });
  }

  for (const type of ['Shader', 'Program']) {
    const query = wasm['get' + type + 'Parameter'];
    gl['get' + type + 'Parameter'] = (id, parameter) => {
      const result = query(id, parameter);
      return parameter >= 0x8b80 && parameter <= 0x8b83 ? Boolean(result) : result;
    };
    gl['get' + type + 'InfoLog'] = (id) => {
      const size = query(id, 0x8b84);
      if (size <= 1) return '';
      return temporary(size, (ptr) => {
        wasm['glGet' + type + 'InfoLog'](id, size, 0, ptr);
        return module.UTF8ToString(ptr, size);
      });
    };
  }
  gl.shaderSource = (shader, code) => string(code, (ptr) => wasm.shaderSource(shader, ptr));
  gl.bindAttribLocation = (program, index, name) =>
    string(name, (ptr) => wasm.glBindAttribLocation(program, index, ptr));
  gl.getUniformBlockIndex = (program, name) =>
    string(name, (ptr) => wasm.glGetUniformBlockIndex(program, ptr) >>> 0);
  gl.getUniformLocation = (program, name) => {
    const location = string(name, (ptr) => wasm.glGetUniformLocation(program, ptr));
    return location === -1 ? null : location;
  };
  for (const size of [2, 3, 4]) {
    for (const suffix of ['fv', 'iv', 'uiv']) {
      const name = size + suffix;
      gl['uniform' + name] = (location, data) =>
        transfer(data, (ptr) => wasm['glUniform' + name](location, data.length / size, ptr));
    }
    for (const rows of [2, 3, 4]) {
      const name = 'Matrix' + size + (size === rows ? '' : 'x' + rows) + 'fv';
      gl['uniform' + name] = (location, transpose, data) =>
        transfer(data, (ptr) =>
          wasm['glUniform' + name](location, data.length / (size * rows), transpose, ptr),
        );
    }
  }
  for (const suffix of ['fv', 'iv', 'uiv'])
    gl['clearBuffer' + suffix] = (buffer, index, data) =>
      transfer(data, (ptr) => wasm['glClearBuffer' + suffix](buffer, index, ptr));
  gl.bufferData = (target, data, usage) =>
    typeof data === 'number'
      ? wasm.glBufferData(target, data, 0, usage)
      : transfer(data, (ptr) => wasm.glBufferData(target, data.byteLength, ptr, usage));
  gl.bufferSubData = (target, offset, data) =>
    transfer(data, (ptr) => wasm.glBufferSubData(target, offset, data.byteLength, ptr));
  gl.getBufferSubData = (target, offset, data) =>
    transfer(
      data,
      (ptr) => {
        if (!wasm.getBufferSubData(target, offset, data.byteLength, ptr))
          throw new Error('GLX could not map the readback buffer');
      },
      true,
    );
  for (const name of ['texImage2D', 'texImage3D', 'texSubImage2D', 'texSubImage3D', 'readPixels']) {
    const fn = gl[name];
    gl[name] = (...args) => transfer(args.pop(), (ptr) => fn(...args, ptr), name === 'readPixels');
  }
  for (const name of ['compressedTexSubImage2D', 'compressedTexSubImage3D']) {
    const fn = gl[name];
    gl[name] = (...args) => {
      const last = args.pop();
      if (typeof last === 'number') return fn(...args, last);
      return transfer(last, (ptr) => fn(...args, last.byteLength, ptr));
    };
  }
  gl.drawBuffers = (list) =>
    transfer(new Uint32Array(list), (ptr) => wasm.glDrawBuffers(list.length, ptr));
  gl.invalidateFramebuffer = (target, list) =>
    transfer(new Uint32Array(list), (ptr) =>
      wasm.glInvalidateFramebuffer(target, list.length, ptr),
    );

  // The SDK has no query-object result API. Do not advertise timer queries
  // or parallel shader completion via the underlying JS context.
  const unsupported = /disjoint_timer_query|parallel_shader_compile/i;
  gl.getSupportedExtensions = () =>
    context.getSupportedExtensions()?.filter((name) => !unsupported.test(name)) ?? [];
  gl.getExtension = (name) => (unsupported.test(name) ? null : context.getExtension(name));
  gl.getParameter = (key) => context.getParameter(key);
  gl.getIndexedParameter = (key, index) => context.getIndexedParameter(key, index);
  gl.isContextLost = () => context.isContextLost?.() ?? false;
  gl.VERSION = context.VERSION;
  gl.canvas = context.canvas;
  return gl;
}

// A module and a GLX command buffer live for exactly one native wgpu host.
// Surface re-entry on game reload uses this same lease.
export async function createWechatGlx(native, canvas, factory) {
  if (!native.wx.env?.isSupportEmscriptenGLX) return undefined;
  const context = canvas.getContext('wxwebgl2', {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'default',
  });
  const api = context?.emscriptenGLX;
  if (!api?.isWebGL2) return undefined;
  if (
    !Number.isInteger(api.ctxid) ||
    typeof api.registerAfterDoFrame !== 'function' ||
    typeof api.batchRenderAsync !== 'function' ||
    typeof api.batchRender !== 'function'
  )
    throw new Error('Incomplete WeChat EmscriptenGLX context');
  let wasm;
  const module = await new Promise((resolve, reject) => {
    factory({
      canvas,
      wasmApi: native.WXWebAssembly,
      instantiateWasm(imports, receive) {
        native.WXWebAssembly.instantiate('payload/wasm/glx.wasm.br', imports)
          .then(({ instance, module }) => {
            wasm = instance.exports;
            receive(instance, module);
          })
          .catch(reject);
        return {};
      },
    }).then(resolve, reject);
  });
  wasm.glxInit(1);
  let synchronous = 0;
  let asynchronous = 0;
  module.wxContextGlobal = {
    ...api,
    registerAfterDoFrame: (callback) => api.registerAfterDoFrame(callback),
    batchRender(data, extra) {
      synchronous++;
      return api.batchRender(data, extra);
    },
    batchRenderAsync(data) {
      asynchronous++;
      return api.batchRenderAsync(data);
    },
  };
  wasm.glxInitBufferDataAndGlState(2, api.platform);
  const id = module.GL.registerContext(context, {
    majorVersion: 2,
    enableExtensionsByDefault: false,
  });
  if (!module.GL.makeContextCurrent(id)) throw new Error('Cannot activate the GLX context');
  wasm.glxUpdateContextId(api.ctxid);
  const gl = webGlBindings(context, module, wasm);
  // Keep gameplay and input on the real canvas. Only the wgpu host sees
  // the WebGL2 view of the admitted wxwebgl2 surface.
  const surface = new Proxy(canvas, {
    get(target, key) {
      if (key === 'getContext') return (kind) => (kind === 'webgl2' ? gl : null);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, key, value) {
      return Reflect.set(target, key, value, target);
    },
  });
  const direct = Object.create(null);
  for (const [key, fn] of Object.entries(wasm))
    if (key.startsWith('direct_')) direct[key.slice(7)] = fn;
  return { surface, direct, batches: () => ({ synchronous, asynchronous }) };
}

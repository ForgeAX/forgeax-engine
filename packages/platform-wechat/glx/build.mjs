import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sdkDigest = '01bbc952c5785ab6e06593444e251d4e3a6e5600105cf10bf03b6b39f4f9c202';

// Only this pinned SDK's GLES API is admitted. The original web-sys imports
// still handle externrefs and strings. The side module never owns wgpu state.
const calls = `
AttachShader BindAttribLocation BindBuffer BindBufferRange BindFramebuffer BindRenderbuffer
BindSampler BindTexture BindVertexArray BlitFramebuffer BufferData BufferSubData ClearBufferfv
ClearBufferiv ClearBufferuiv CompileShader CompressedTexSubImage2D CompressedTexSubImage3D
CopyBufferSubData CopyTexSubImage2D CopyTexSubImage3D CreateProgram CreateShader DeleteProgram
DeleteShader DeleteSync DrawBuffers FenceSync Finish FramebufferRenderbuffer FramebufferTexture2D
FramebufferTextureLayer GetProgramInfoLog GetShaderInfoLog GetUniformBlockIndex GetUniformLocation
InvalidateFramebuffer LinkProgram ReadPixels RenderbufferStorageMultisample SamplerParameterf
SamplerParameteri TexImage2D TexImage3D TexParameteri TexStorage2D TexStorage3D TexSubImage2D
TexSubImage3D Uniform1f Uniform1i Uniform1ui Uniform4f UniformBlockBinding UseProgram
Uniform2fv Uniform3fv Uniform4fv Uniform2iv Uniform3iv Uniform4iv Uniform2uiv Uniform3uiv Uniform4uiv
UniformMatrix2fv UniformMatrix3fv UniformMatrix4fv UniformMatrix2x3fv UniformMatrix2x4fv
UniformMatrix3x2fv UniformMatrix3x4fv UniformMatrix4x2fv UniformMatrix4x3fv
`
  .trim()
  .split(/\s+/);

/** Build only on explicit SDK selection. The game owner supplies the archive. */
export async function buildWechatGlx(sdkRoot, output) {
  const archive = resolve(sdkRoot, 'libemscriptenglx_3.1.51.a');
  if (
    createHash('sha256')
      .update(await readFile(archive))
      .digest('hex') !== sdkDigest
  )
    throw new Error('Expected the official WeChat EmscriptenGLX 0.1.12 library for emsdk 3.1.51');
  const { stdout } = await run('emcc', ['--version']);
  if (!/\b3\.1\.51\b/.test(stdout)) throw new Error('EmscriptenGLX requires emsdk 3.1.51 on PATH');
  const object = resolve(output, 'bindings.o');
  const glue = resolve(output, 'glx.mjs');
  const common = ['-mreference-types', '-mbulk-memory'];
  await run('emcc', [
    '-O2',
    ...common,
    '-c',
    resolve(import.meta.dirname, 'bindings.c'),
    '-o',
    object,
  ]);
  // -O1 preserves original export names so WXWebAssembly can link scalar WebGL imports directly.
  await run('em++', [
    '-O1',
    ...common,
    '--no-entry',
    object,
    archive,
    ...calls.map((name) => '-Wl,--export=gl' + name),
    '-sEXPORTED_FUNCTIONS=_glxInit,_glxInitBufferDataAndGlState,_glxUpdateContextId,_glxCommandBufferFlush,_malloc,_free',
    '-sEXPORTED_RUNTIME_METHODS=GL,stringToUTF8,lengthBytesUTF8,UTF8ToString',
    '-sMODULARIZE=1',
    '-sEXPORT_ES6=1',
    '-sENVIRONMENT=web',
    '-sMAX_WEBGL_VERSION=2',
    '-sMIN_WEBGL_VERSION=2',
    '-sFULL_ES3=1',
    '-sALLOW_MEMORY_GROWTH=1',
    '-sDYNAMIC_EXECUTION=0',
    '-sFILESYSTEM=0',
    '-sINCOMING_MODULE_JS_API=instantiateWasm,wxContextGlobal,canvas,print,printErr',
    '-sGL_ENABLE_GET_PROC_ADDRESS=0',
    '-o',
    glue,
  ]);
  const wasm = await readFile(resolve(output, 'glx.wasm'));
  const module = new WebAssembly.Module(wasm);
  const names = new Set(WebAssembly.Module.exports(module).map((x) => x.name));
  for (const fn of [
    'direct_drawElementsInstanced',
    'direct_drawArraysInstanced',
    ...calls.map((n) => 'gl' + n),
  ])
    if (!names.has(fn)) throw new Error('Missing EmscriptenGLX export ' + fn);
  // WXWebAssembly accepts package paths only. Keep the ABI and memory local
  // to this factory and route all loading through the host's instantiateWasm.
  const source = await readFile(glue, 'utf8');
  if (
    !source.includes('function(moduleArg = {}) {') ||
    !source.includes("new URL('glx.wasm', import.meta.url).href")
  )
    throw new Error('Unexpected emsdk 3.1.51 loader');
  await writeFile(
    glue,
    source
      .replace(
        'function(moduleArg = {}) {',
        'function(moduleArg = {}) {\nconst WebAssembly = moduleArg.wasmApi;',
      )
      .replace("new URL('glx.wasm', import.meta.url).href", "'glx.wasm'")
      .replaceAll('import.meta.url', "'glx.mjs'"),
  );
  return { wasm, glue };
}

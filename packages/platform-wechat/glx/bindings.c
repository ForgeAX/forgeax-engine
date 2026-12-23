// The pinned web-sys ABI passes a context externref before scalar GL arguments.
// A single GLX context owns this instance. No JS trampolines, copied command
// queue, or alternate shader/pipeline logic on the hot path.
#include <GLES3/gl3.h>
#include <emscripten.h>
#include <string.h>

#define DIRECT(name, ...) EMSCRIPTEN_KEEPALIVE void direct_##name(__externref_t context, ##__VA_ARGS__)
#define ONE(name, fn) DIRECT(name, int a) { fn(a); }
#define TWO(name, fn) DIRECT(name, int a, int b) { fn(a, b); }
#define FOUR(name, fn) DIRECT(name, int a, int b, int c, int d) { fn(a, b, c, d); }

ONE(activeTexture, glActiveTexture)
ONE(blendEquation, glBlendEquation)
ONE(clear, glClear)
ONE(clearStencil, glClearStencil)
ONE(cullFace, glCullFace)
ONE(depthFunc, glDepthFunc)
ONE(depthMask, glDepthMask)
ONE(disable, glDisable)
ONE(disableVertexAttribArray, glDisableVertexAttribArray)
ONE(enable, glEnable)
ONE(enableVertexAttribArray, glEnableVertexAttribArray)
ONE(frontFace, glFrontFace)
ONE(readBuffer, glReadBuffer)
ONE(stencilMask, glStencilMask)
TWO(blendEquationSeparate, glBlendEquationSeparate)
TWO(blendFunc, glBlendFunc)
TWO(pixelStorei, glPixelStorei)
TWO(stencilMaskSeparate, glStencilMaskSeparate)
TWO(vertexAttribDivisor, glVertexAttribDivisor)
FOUR(blendFuncSeparate, glBlendFuncSeparate)
FOUR(colorMask, glColorMask)
FOUR(drawArraysInstanced, glDrawArraysInstanced)
FOUR(renderbufferStorage, glRenderbufferStorage)
FOUR(scissor, glScissor)
FOUR(stencilFuncSeparate, glStencilFuncSeparate)
FOUR(stencilOpSeparate, glStencilOpSeparate)
FOUR(viewport, glViewport)
DIRECT(flush) { glFlush(); }
DIRECT(drawArrays, int mode, int first, int count) { glDrawArrays(mode, first, count); }
DIRECT(drawElementsInstanced, int mode, int count, int type, int offset, int instances) {
  glDrawElementsInstanced(mode, count, type, (const void *)offset, instances);
}
DIRECT(vertexAttribPointer, int i, int n, int type, int normalized, int stride, int offset) {
  glVertexAttribPointer(i, n, type, normalized, stride, (const void *)offset);
}
DIRECT(vertexAttribIPointer, int i, int n, int type, int stride, int offset) {
  glVertexAttribIPointer(i, n, type, stride, (const void *)offset);
}
DIRECT(clearDepth, float depth) { glClearDepthf(depth); }
DIRECT(depthRange, float near, float far) { glDepthRangef(near, far); }
DIRECT(polygonOffset, float factor, float units) { glPolygonOffset(factor, units); }
DIRECT(blendColor, float r, float g, float b, float a) { glBlendColor(r, g, b, a); }

// Adapt the WebGL single-object and string conventions to GLES.
#define OBJECT(name, plural) \
  EMSCRIPTEN_KEEPALIVE GLuint create##name(void) { GLuint id = 0; glGen##plural(1, &id); return id; } \
  EMSCRIPTEN_KEEPALIVE void delete##name(GLuint id) { glDelete##plural(1, &id); }
OBJECT(Buffer, Buffers)
OBJECT(Texture, Textures)
OBJECT(Sampler, Samplers)
OBJECT(Framebuffer, Framebuffers)
OBJECT(Renderbuffer, Renderbuffers)
OBJECT(VertexArray, VertexArrays)
OBJECT(Query, Queries)

#define PARAM(name) \
  EMSCRIPTEN_KEEPALIVE GLint get##name##Parameter(GLuint id, GLenum parameter) { \
    GLint value = 0; glGet##name##iv(id, parameter, &value); return value; \
  }
PARAM(Program)
PARAM(Shader)
EMSCRIPTEN_KEEPALIVE void shaderSource(GLuint shader, const char *source) {
  glShaderSource(shader, 1, &source, NULL);
}
EMSCRIPTEN_KEEPALIVE int getSyncParameter(GLsync sync, GLenum parameter) {
  GLint status = 0;
  glGetSynciv(sync, parameter, 1, NULL, &status);
  return status;
}
EMSCRIPTEN_KEEPALIVE GLenum clientWaitSync(GLsync sync, GLbitfield flags, double timeout) {
  return glClientWaitSync(sync, flags, (GLuint64)timeout);
}
EMSCRIPTEN_KEEPALIVE int getBufferSubData(GLenum target, GLintptr offset, GLsizeiptr size, void *out) {
  if (!size) return 1;
  void *data = glMapBufferRange(target, offset, size, GL_MAP_READ_BIT);
  if (!data) return 0;
  memcpy(out, data, size);
  return glUnmapBuffer(target);
}

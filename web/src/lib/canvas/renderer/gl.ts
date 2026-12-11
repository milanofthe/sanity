export type GL = WebGL2RenderingContext;

const RGBA8_BYTES = 4;
const MIP_CHAIN = 4 / 3;

export function textureBytes(w: number, h: number, mipmapped = true): number {
  return w * h * RGBA8_BYTES * (mipmapped ? MIP_CHAIN : 1);
}

export function createContext(canvas: HTMLCanvasElement): GL {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    desynchronized: true,
    powerPreference: 'high-performance',
    // A skipped frame keeps the last picture: https://registry.khronos.org/webgl/specs/latest/1.0/#THE_DRAWING_BUFFER
    preserveDrawingBuffer: true,
  });
  if (!gl) throw new Error('WebGL2 is not available');
  return gl;
}

function compile(gl: GL, type: number, src: string, label: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`${label} shader failed: ${log}`);
  }
  return sh;
}

export function createProgram(gl: GL, vsSrc: string, fsSrc: string, label = 'program'): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc, `${label} vertex`);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc, `${label} fragment`);
  const p = gl.createProgram()!;
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error(`${label} link failed: ${log}`);
  }
  return p;
}

export function uniforms(gl: GL, p: WebGLProgram, names: string[]): Record<string, WebGLUniformLocation | null> {
  const out: Record<string, WebGLUniformLocation | null> = {};
  for (const n of names) out[n] = gl.getUniformLocation(p, n);
  return out;
}

export function unitQuad(gl: GL): WebGLBuffer {
  const b = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  return b;
}

export class InstanceBuffer {
  buf: WebGLBuffer;
  data: Float32Array;
  readonly stride: number;
  count = 0;
  private capacity: number;
  private gl: GL;

  constructor(gl: GL, stride: number, initialInstances = 4096) {
    this.gl = gl;
    this.stride = stride;
    this.capacity = initialInstances;
    this.data = new Float32Array(initialInstances * stride);
    this.buf = gl.createBuffer()!;
  }

  reset(): void {
    this.count = 0;
  }

  reserve(extra: number): void {
    const need = this.count + extra;
    if (need <= this.capacity) return;
    while (this.capacity < need) this.capacity *= 2;
    const next = new Float32Array(this.capacity * this.stride);
    next.set(this.data);
    this.data = next;
  }

  alloc(): number {
    if (this.count >= this.capacity) {
      this.capacity *= 2;
      const next = new Float32Array(this.capacity * this.stride);
      next.set(this.data);
      this.data = next;
    }
    return this.count++ * this.stride;
  }

  upload(): void {
    if (this.count === 0) return;
    const { gl } = this;
    const floats = this.count * this.stride;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    // Orphans only the used part: https://github.com/milanofthe/sanity/issues/85
    gl.bufferData(gl.ARRAY_BUFFER, floats * 4, gl.DYNAMIC_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, floats);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buf);
  }
}

export function instanceAttribs(
  gl: GL,
  p: WebGLProgram,
  strideFloats: number,
  attrs: [name: string, size: number, offsetFloats: number][],
): void {
  const strideBytes = strideFloats * 4;
  for (const [name, size, off] of attrs) {
    const loc = gl.getAttribLocation(p, name);
    if (loc < 0) continue;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, strideBytes, off * 4);
    gl.vertexAttribDivisor(loc, 1);
  }
}

export function quadVertexArray(gl: GL, p: WebGLProgram, quad: WebGLBuffer): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const loc = gl.getAttribLocation(p, 'aCorner');
  if (loc >= 0) {
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(loc, 0);
  }
  gl.bindVertexArray(null);
  return vao;
}

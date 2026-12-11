export function fakeGl(fields: Record<string, unknown> = {}): { gl: WebGL2RenderingContext; deleted: object[] } {
  const deleted: object[] = [];
  const target: Record<string, unknown> = {
    getParameter: () => 2048,
    getExtension: () => null,
    createTexture: () => ({}),
    createBuffer: () => ({}),
    createFramebuffer: () => ({}),
    deleteTexture: (t: object) => deleted.push(t),
    drawingBufferWidth: 0,
    drawingBufferHeight: 0,
    ...fields,
  };
  const gl = new Proxy(target, {
    get: (t, key) => {
      if (typeof key !== 'string') return undefined;
      if (key in t) return t[key];
      return /^[A-Z0-9_]+$/.test(key) ? 0 : () => {};
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, deleted };
}

import { OverviewRaster, type RasterInput } from './raster';

const raster = new OverviewRaster();

self.onmessage = (e: MessageEvent<{ id: number; input: RasterInput }>) => {
  const { id, input } = e.data;
  const levels: { level: number; w: number; h: number; data: Uint8Array }[] = [];
  raster.run(input, (level, w, h, scratch) => levels.push({ level, w, h, data: scratch.slice() }));
  (self as unknown as Worker).postMessage({ id, levels }, levels.map((l) => l.data.buffer));
};

import { LayoutHost, type LayoutRequest } from './host.ts';

const host = new LayoutHost();
let queued = false;

self.onmessage = (e: MessageEvent<LayoutRequest>) => {
  host.take(e.data);
  if (queued) return;
  queued = true;
  setTimeout(() => {
    queued = false;
    const out = host.run();
    if (out) (self as unknown as Worker).postMessage(out.packed, out.transfer);
  });
};

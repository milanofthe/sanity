import test from 'node:test';
import assert from 'node:assert/strict';
import { ImageDecoder } from './imagedecode.ts';

test('the bytes handed to a decode stay with the caller', () => {
  const posted: unknown[][] = [];
  class FakeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    postMessage(...args: unknown[]) {
      posted.push(args);
    }
    terminate() {}
  }
  const real = globalThis.Worker;
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  try {
    const decoder = new ImageDecoder();
    const thumbnail = new ArrayBuffer(64);
    void decoder.decode(thumbnail, 128);
    void decoder.decode(thumbnail, 128);
    assert.equal(posted.length, 2);
    for (const args of posted) assert.equal(args.length, 1, 'posted with a transfer list');
    decoder.dispose();
  } finally {
    globalThis.Worker = real;
  }
});

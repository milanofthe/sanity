import type { Attachment } from 'svelte/attachments';

export function dismiss(onclose: () => void): Attachment<HTMLElement> {
  return (node) => {
    const pointer = (e: PointerEvent) => {
      if (!node.contains(e.target as Node)) onclose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onclose();
    };
    window.addEventListener('pointerdown', pointer);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', pointer);
      window.removeEventListener('keydown', key);
    };
  };
}

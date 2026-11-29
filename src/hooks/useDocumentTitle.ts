import { useEffect } from 'react';

export function useDocumentTitle(title: string) {
  useEffect(() => {
    const originalTitle = document.title;
    document.title = !title
      ? 'Movius — Nonton Film & Drakor Sub Indo'
      : /movius/i.test(title)
      ? title
      : `${title} — Movius`;
    return () => {
      document.title = originalTitle;
    };
  }, [title]);
}

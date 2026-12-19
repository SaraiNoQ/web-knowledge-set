import { useLayoutEffect, useState } from "react";

interface Visit<View extends string> {
  documentId: string | null;
  view: View;
  search: boolean;
  map: boolean;
  collapsed: boolean;
  fromMap: boolean;
}

function samePage(a: Visit<string>, b: Visit<string>) {
  return a.documentId === b.documentId && (a.documentId !== null ||
    (a.map === b.map && a.view === b.view && a.search === b.search));
}

// Record accepted workspace changes, including quick search, related links and tab switches.
// Closing or evicting a tab does not remove the page from reading history.
export function useReadingHistory<View extends string>(active: boolean, visit: Visit<View>) {
  const { documentId, view, search, map, collapsed, fromMap } = visit;
  const [history, setHistory] = useState<{ pages: Visit<View>[]; index: number }>({ pages: [], index: -1 });
  useLayoutEffect(() => {
    if (!active) return;
    const page = { documentId, view, search, map, collapsed, fromMap };
    setHistory(previous => {
      const { pages, index } = previous;
      if (pages[index] && samePage(pages[index], page)) {
        // Update the sidebar snapshot in place. Replaying a visit must retain the forward path.
        return { pages: pages.map((item, i) => i === index ? page : item), index };
      }
      const next = [...pages.slice(0, index + 1), page].slice(-100);
      return { pages: next, index: next.length - 1 };
    });
  }, [active, documentId, view, search, map, collapsed, fromMap]);

  const forget = (id: string) => setHistory(previous => {
    const pages: Visit<View>[] = [];
    let index = -1;
    previous.pages.forEach((page, i) => {
      if (page.documentId === id) return;
      if (!pages.length || !samePage(pages[pages.length - 1], page)) pages.push(page);
      if (i <= previous.index) index = pages.length - 1;
    });
    return { pages, index };
  });

  return {
    back: history.pages[history.index - 1],
    forward: history.pages[history.index + 1],
    move: (step: -1 | 1) => setHistory({ ...history, index: history.index + step }),
    forget,
  };
}

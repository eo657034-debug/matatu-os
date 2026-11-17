import { Children, isValidElement, useCallback, useEffect, useState, type ReactNode } from "react";

/**
 * Hash-driven pages. Each console is a set of screens rather than one long
 * document, so a nav click swaps the screen and the URL stays shareable.
 * `ids` must be a stable module-level array; inner anchors that are not page
 * ids keep the current screen and scroll to their element instead.
 */
export function usePageRoute(ids: readonly string[], fallback: string) {
  const read = useCallback(() => window.location.hash.replace(/^#/, ""), []);
  const valid = useCallback((id: string) => ids.includes(id), [ids]);
  const [page, setPage] = useState(() => (valid(read()) ? read() : fallback));

  useEffect(() => {
    if (!valid(read())) window.history.replaceState(null, "", `#${page}`);
    const onHashChange = () => {
      const id = read();
      if (!valid(id)) return;
      setPage(id);
      window.scrollTo({ top: 0 });
      document.querySelector<HTMLElement>(".page-body")?.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [page, read, valid]);

  const navigate = useCallback((id: string) => {
    if (read() === id) { setPage(id); window.scrollTo({ top: 0 }); return; }
    window.location.hash = id;
  }, [read]);

  return { page, navigate };
}

/** Renders the child whose `id` matches the active page, and nothing else. */
export function Pages({ active, children }: { active: string; children: ReactNode }) {
  const match = Children.toArray(children).find(
    (node) => isValidElement(node) && (node.props as { id?: string }).id === active
  );
  return <>{match ?? null}</>;
}

export function PageFrame({ title, tabs, children }: { title?: string; tabs?: ReactNode; children: ReactNode }) {
  return (
    <div className="page-view">
      {tabs && <div className="page-tabs">{tabs}</div>}
      {title && <h2 className="page-title">{title}</h2>}
      <div className="page-body">{children}</div>
    </div>
  );
}

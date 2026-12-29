import type { ReactNode } from "react";
import { useEffect } from "react";

/** A page's top bar and body. `title` also names the browser tab. */
export function Page({ title, bar, children }: { title: string; bar: ReactNode; children: ReactNode }) {
  useEffect(() => {
    document.title = `${title} – Cloud Agents`;
  }, [title]);
  return (
    <>
      <header className="sticky top-12 z-20 flex h-12 items-center gap-2 border-b bg-canvas px-4 text-sm md:top-0 md:px-6">
        {bar}
      </header>
      <div className="mx-auto w-full max-w-[1360px] px-4 py-6 md:px-6">{children}</div>
    </>
  );
}

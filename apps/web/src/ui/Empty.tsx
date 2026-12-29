import type { ReactNode } from "react";

export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-3 px-6 py-10 text-center text-sm text-muted">
      <div>{children}</div>
      {action}
    </div>
  );
}

import type { ReactNode } from "react";

export function Empty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="panel grid justify-items-start gap-4 p-6">
      <p className="text-muted">{children}</p>
      {action}
    </div>
  );
}

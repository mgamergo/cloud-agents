import type { KeyboardEvent, ReactNode } from "react";
import { useId, useRef } from "react";

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  children,
  label,
  keepMounted,
}: {
  tabs: readonly { value: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  children: (tab: T) => ReactNode;
  label: string;
  keepMounted?: T;
}) {
  const id = useId();
  const buttons = useRef(new Map<T, HTMLButtonElement>());

  function handleKey(event: KeyboardEvent<HTMLButtonElement>, current: T) {
    const enabled = tabs.filter((tab) => !tab.disabled);
    const index = enabled.findIndex((tab) => tab.value === current);
    let target: number;
    switch (event.key) {
      case "Home":
        target = 0;
        break;
      case "End":
        target = enabled.length - 1;
        break;
      case "ArrowLeft":
        target = (index - 1 + enabled.length) % enabled.length;
        break;
      case "ArrowRight":
        target = (index + 1) % enabled.length;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = enabled[target];
    if (next) {
      onChange(next.value);
      buttons.current.get(next.value)?.focus();
    }
  }

  return (
    <>
      <div className="flex gap-4 border-b px-4" role="tablist" aria-label={label}>
        {tabs.map((tab) => (
          <button
            key={tab.value}
            ref={(node) => {
              if (node) buttons.current.set(tab.value, node);
              else buttons.current.delete(tab.value);
            }}
            className="-mb-px h-10 border-b-2 border-transparent text-sm font-medium text-muted hover:text-ink disabled:opacity-45 aria-selected:border-ink aria-selected:text-ink"
            id={`${id}-${tab.value}`}
            type="button"
            role="tab"
            aria-selected={tab.value === value}
            aria-controls={`${id}-panel-${tab.value}`}
            tabIndex={tab.value === value ? 0 : -1}
            disabled={tab.disabled}
            onClick={() => onChange(tab.value)}
            onKeyDown={(event) => handleKey(event, tab.value)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.value}
          id={`${id}-panel-${tab.value}`}
          className={tab.value === keepMounted ? "tab-panel-retained" : undefined}
          role="tabpanel"
          aria-labelledby={`${id}-${tab.value}`}
          inert={tab.value !== value}
          hidden={tab.value !== value}
          tabIndex={tab.value === value ? 0 : -1}
        >
          {(tab.value === value || tab.value === keepMounted) && children(tab.value)}
        </div>
      ))}
    </>
  );
}

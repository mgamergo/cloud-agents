import type { CatalogModel } from "@ca/contracts";
import { ChevronDown } from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toggleModelSelection } from "../lanes/model";

function price(model: CatalogModel) {
  return `$${model.inputPerMTok} in, $${model.outputPerMTok} out`;
}

/** Multi-select launcher. The popover is portaled because composer glow/overflow would clip it. */
export function ModelPicker({
  models,
  selected,
  onChange,
  disabled,
}: {
  models: CatalogModel[];
  selected: string[];
  onChange: (models: string[]) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (
        !trigger.current?.contains(event.target as Node) &&
        !popover.current?.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    const reposition = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      setPosition({
        left: Math.max(12, Math.min(rect.left, window.innerWidth - 432)),
        top: Math.min(rect.bottom + 8, window.innerHeight - 320),
      });
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    reposition();
    document.addEventListener("keydown", closeOnEscape);
    document.addEventListener("pointerdown", close);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
      document.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const selectedModels = models.filter((model) => selected.includes(model.id));
  return (
    <div className="model-select control">
      <span id="model-picker-label">Models</span>
      <button
        ref={trigger}
        type="button"
        className="model-trigger"
        aria-labelledby="model-picker-label"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="dots" aria-hidden="true">
          {selectedModels.map((model) => (
            <i className="dot" style={{ "--c": model.hue } as CSSProperties} key={model.id} />
          ))}
        </span>
        <span>{selectedModels.length === 1 ? selectedModels[0]?.label : `${selected.length} models`}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div className="picker-pop" ref={popover} style={position} role="dialog" aria-label="Choose models">
            <div className="picker-head">
              <span>
                Each model gets its own sandbox and opens its own pull request. Prices are per million tokens.
              </span>
              {selected.length >= 4 && <span>You can run 4 at once.</span>}
            </div>
            {models.map((model) => {
              const active = selected.includes(model.id);
              const full = !active && selected.length >= 4;
              return (
                <button
                  type="button"
                  key={model.id}
                  className={`model-option${full ? " disabled" : ""}`}
                  aria-pressed={active}
                  disabled={full}
                  onClick={() => onChange(toggleModelSelection(selected, model.id))}
                >
                  <span className="dot" style={{ "--c": model.hue } as CSSProperties} />
                  <span className="copy">
                    <b>{model.label}</b>
                    <small>{model.blurb}</small>
                  </span>
                  <span className="price">{price(model)}</span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

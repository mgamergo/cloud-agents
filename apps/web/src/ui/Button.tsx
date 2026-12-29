import type { ComponentProps } from "react";
import { cn } from "./cn";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const variants: Record<Variant, string> = {
  primary: "bg-ink text-canvas hover:bg-ink/85",
  secondary: "border border-line-strong bg-canvas hover:bg-hover",
  ghost: "text-muted hover:bg-hover hover:text-ink",
  danger: "border border-line-strong bg-canvas text-bad hover:bg-bad/8",
};

export function buttonClass(variant: Variant = "secondary", className?: string) {
  return cn(
    "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-45",
    variants[variant],
    className,
  );
}

type ButtonProps = ComponentProps<"button"> & { variant?: Variant; loading?: boolean };

export function Button({
  variant,
  type = "button",
  loading,
  disabled,
  className,
  children,
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      className={buttonClass(variant, className)}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading}
    >
      {children}
    </button>
  );
}

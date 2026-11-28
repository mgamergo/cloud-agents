import type { ComponentProps } from "react";
import { cn } from "./cn";

type ButtonProps = ComponentProps<"button"> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  loading?: boolean;
};

export function Button({
  variant = "secondary",
  size = "md",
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
      className={cn("button", `button-${variant}`, `button-${size}`, className)}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading}
    >
      {children}
    </button>
  );
}

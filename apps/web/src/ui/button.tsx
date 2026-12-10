/** the one button: variants by role, sizes on one height scale. */
import { type ButtonHTMLAttributes, forwardRef } from "react"
import { cn } from "./cn.ts"

type Variant = "default" | "primary" | "ghost" | "outline" | "danger"
type Size = "xs" | "sm" | "md" | "icon" | "icon-sm"

const VARIANT: Record<Variant, string> = {
  default: "bg-accent text-accent-foreground hover:bg-accent/80",
  primary: "bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs",
  ghost: "text-muted-foreground hover:bg-accent hover:text-foreground",
  outline: "border border-input bg-transparent hover:bg-accent",
  danger: "bg-destructive text-white hover:bg-destructive/90",
}
const SIZE: Record<Size, string> = {
  xs: "h-6 px-2 text-xs gap-1",
  sm: "h-7 px-2.5 text-[13px] gap-1.5",
  md: "h-8 px-3 text-sm gap-2",
  icon: "size-8 justify-center",
  "icon-sm": "size-7 justify-center",
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "sm", className, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "inline-flex shrink-0 select-none items-center whitespace-nowrap rounded-[var(--radius-control)] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0",
        VARIANT[variant],
        SIZE[size],
        className,
      )}
      {...rest}
    />
  )
})

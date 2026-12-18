import { useState, useRef, useEffect, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  sublabel?: string;
}

interface GlassSelectProps {
  value: string;
  options: SelectOption[];
  placeholder?: string;
  icon?: ReactNode;
  disabled?: boolean;
  size?: "sm" | "md";
  accent?: "purple" | "rose" | "blue" | "emerald";
  className?: string;
  onChange: (value: string) => void;
}

/** 定制深色玻璃拟态下拉选择器（替代原生丑陋的系统 <select>） */
export default function GlassSelect({
  value,
  options,
  placeholder = "请选择...",
  icon,
  disabled = false,
  size = "md",
  accent = "purple",
  className = "",
  onChange,
}: GlassSelectProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open]);

  const accentStyles = {
    purple: {
      openBorder: "border-purple-400/60 ring-2 ring-purple-500/20",
      activeItem: "bg-purple-500/20 text-purple-200",
      check: "text-purple-300",
    },
    rose: {
      openBorder: "border-rose-400/60 ring-2 ring-rose-500/20",
      activeItem: "bg-rose-500/20 text-rose-200",
      check: "text-rose-300",
    },
    blue: {
      openBorder: "border-blue-400/60 ring-2 ring-blue-500/20",
      activeItem: "bg-blue-500/20 text-blue-200",
      check: "text-blue-300",
    },
    emerald: {
      openBorder: "border-emerald-400/60 ring-2 ring-emerald-500/20",
      activeItem: "bg-emerald-500/20 text-emerald-200",
      check: "text-emerald-300",
    },
  }[accent];

  const sizeClass =
    size === "sm" ? "px-3 py-1.5 text-xs rounded-xl gap-2" : "px-3.5 py-2.5 text-sm rounded-xl gap-2.5";

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={`w-full flex items-center justify-between bg-white/[0.06] hover:bg-white/[0.1] border transition-all text-left disabled:opacity-45 disabled:cursor-not-allowed ${sizeClass} ${
          open ? accentStyles.openBorder : "border-white/12 hover:border-white/20"
        }`}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1">
          {icon && <span className="shrink-0">{icon}</span>}
          <span className={`truncate ${selected ? "text-slate-100" : "text-slate-400"}`}>
            {selected ? selected.label : placeholder}
          </span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${
            open ? "rotate-180 text-white" : ""
          }`}
        />
      </button>

      {open && (
        <div className="absolute left-0 right-0 mt-1.5 z-50 min-w-[200px] bg-slate-900/95 backdrop-blur-xl border border-white/15 rounded-xl shadow-2xl shadow-black/60 py-1.5 overflow-hidden">
          <div className="max-h-60 overflow-y-auto scrollbar-thin px-1.5 space-y-0.5">
            {options.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-slate-500">暂无可选项</div>
            ) : (
              options.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left transition-colors ${
                      size === "sm" ? "text-xs" : "text-sm"
                    } ${
                      isSelected
                        ? `${accentStyles.activeItem} font-medium`
                        : "text-slate-200 hover:bg-white/8 hover:text-white"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate">{opt.label}</p>
                      {opt.sublabel && (
                        <p className="text-[11px] text-slate-400 truncate mt-0.5">{opt.sublabel}</p>
                      )}
                    </div>
                    {isSelected && <Check className={`w-3.5 h-3.5 shrink-0 ${accentStyles.check}`} />}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

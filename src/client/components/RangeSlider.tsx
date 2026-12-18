import { useRef, useState } from "react";

interface RangeSliderProps {
  value: number;
  min?: number;
  max: number;
  disabled?: boolean;
  accent?: "purple" | "blue" | "emerald";
  onChange: (value: number) => void;
  onCommit?: (value: number) => void;
  className?: string;
}

/** 定制平滑进度/音量滑块（带渐变填充轨与悬浮发光圆点，替代浏览器原生 range） */
export default function RangeSlider({
  value,
  min = 0,
  max,
  disabled = false,
  accent = "purple",
  onChange,
  onCommit,
  className = "",
}: RangeSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const safeMax = Math.max(min + 1, max);
  const clamped = Math.max(min, Math.min(safeMax, value));
  const pct = ((clamped - min) / (safeMax - min)) * 100;

  const calcValueFromClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return clamped;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return Math.round(min + ratio * (safeMax - min));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    const v = calcValueFromClientX(e.clientX);
    onChange(v);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || disabled) return;
    onChange(calcValueFromClientX(e.clientX));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || disabled) return;
    setDragging(false);
    const v = calcValueFromClientX(e.clientX);
    onChange(v);
    onCommit?.(v);
  };

  const fillClass =
    accent === "purple"
      ? "bg-gradient-to-r from-indigo-400 via-purple-400 to-fuchsia-400"
      : accent === "emerald"
      ? "bg-gradient-to-r from-emerald-400 to-teal-400"
      : "bg-gradient-to-r from-sky-400 to-blue-400";

  const thumbRing =
    accent === "purple"
      ? "shadow-purple-400/50 border-purple-200"
      : accent === "emerald"
      ? "shadow-emerald-400/50 border-emerald-200"
      : "shadow-blue-400/50 border-blue-200";

  return (
    <div
      ref={trackRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => setDragging(false)}
      className={`group relative h-5 flex items-center select-none touch-none ${
        disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer"
      } ${className}`}
    >
      {/* 底轨 */}
      <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
        <div
          className={`h-full rounded-full ${fillClass} transition-[width] duration-75`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {/* 滑块圆点 */}
      {!disabled && (
        <div
          className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white border-2 shadow-md transition-transform ${thumbRing} ${
            dragging ? "scale-125" : "scale-90 group-hover:scale-110"
          }`}
          style={{ left: `${pct}%` }}
        />
      )}
    </div>
  );
}

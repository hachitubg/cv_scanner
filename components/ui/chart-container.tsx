"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ResponsiveContainer } from "recharts";

export function ChartContainer({ children }: { children: ReactNode }) {
  const element = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const target = element.current;
    if (!target) return;
    let active = true;
    const observer = new ResizeObserver(([entry]) => {
      if (!active || !entry) return;
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      setSize((current) => current?.width === width && current?.height === height ? current : { width, height });
    });
    observer.observe(target);
    return () => { active = false; observer.disconnect(); };
  }, []);

  return (
    <div ref={element} className="h-full w-full min-w-0" data-chart-container>
      {size && size.width > 0 && size.height > 0 ? (
        <ResponsiveContainer width={size.width} height={size.height}>{children}</ResponsiveContainer>
      ) : null}
    </div>
  );
}

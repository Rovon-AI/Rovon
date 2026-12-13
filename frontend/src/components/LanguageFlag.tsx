"use client";

import type { LocaleFlagId } from "@/lib/i18n";

interface LanguageFlagProps {
  flag: LocaleFlagId;
  className?: string;
}

const US_STRIPE_INDICES = [0, 1, 2, 3, 4, 5, 6] as const;
const US_STAR_POSITIONS: ReadonlyArray<{ x: number; y: number }> = [
  { x: 1.6, y: 1.5 },
  { x: 4.2, y: 1.5 },
  { x: 6.8, y: 1.5 },
  { x: 2.9, y: 3.1 },
  { x: 5.5, y: 3.1 },
  { x: 1.6, y: 4.7 },
  { x: 4.2, y: 4.7 },
  { x: 6.8, y: 4.7 },
  { x: 2.9, y: 6.2 },
  { x: 5.5, y: 6.2 },
];

/**
 * Renders a crisp inline SVG flag so language options stay consistent across OSes without emoji glyph fallback.
 */
export function LanguageFlag({ flag, className = "" }: LanguageFlagProps) {
  const baseClass =
    `h-3.5 w-5 shrink-0 rounded-[2px] ring-1 ring-black/10 dark:ring-white/15 ${className}`.trim();

  if (flag === "jp") {
    return (
      <svg
        viewBox="0 0 20 14"
        aria-hidden="true"
        className={baseClass}
      >
        <rect width="20" height="14" fill="#ffffff" />
        <circle cx="10" cy="7" r="4.1" fill="#bc002d" />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 20 14"
      aria-hidden="true"
      className={baseClass}
    >
      <rect width="20" height="14" fill="#ffffff" />
      {US_STRIPE_INDICES.map((index) => (
        <rect
          key={index}
          x="0"
          y={index * (14 / 13) * 2}
          width="20"
          height={14 / 13}
          fill="#b22234"
        />
      ))}
      <rect x="0" y="0" width="8.5" height="7.5" fill="#3c3b6e" />
      {US_STAR_POSITIONS.map((star, idx) => (
        <circle
          key={idx}
          cx={star.x}
          cy={star.y}
          r="0.55"
          fill="#ffffff"
        />
      ))}
    </svg>
  );
}

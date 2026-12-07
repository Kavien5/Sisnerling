import React from "react";

export default function MineralLogo({ size = 20, className = "" }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      className={className}
      role="img"
      aria-label="Logo mineral"
      style={{ display: "block", flexShrink: 0 }}
    >
      <polygon points="16,2 8,14 12,14 10,28 22,28 20,14 24,14" fill="#f59e0b" />
      <polygon points="16,2 11,11 16,14 21,11" fill="#fbbf24" />
      <polygon points="16,2 21,11 24,14 16,14" fill="#f97316" opacity="0.6" />
      <polygon points="12,14 10,28 16,28 16,14" fill="#eab308" opacity="0.5" />
      <polygon points="20,14 22,28 16,28 16,14" fill="#d97706" opacity="0.4" />
      <circle cx="12" cy="18" r="1.5" fill="#fff" opacity="0.5" />
      <circle cx="18" cy="20" r="1.2" fill="#fff" opacity="0.4" />
      <circle cx="14" cy="24" r="1" fill="#fff" opacity="0.3" />
      <line x1="16" y1="6" x2="13" y2="12" stroke="#fde68a" strokeWidth="0.8" opacity="0.6" />
      <line x1="16" y1="6" x2="19" y2="12" stroke="#fde68a" strokeWidth="0.8" opacity="0.6" />
    </svg>
  );
}

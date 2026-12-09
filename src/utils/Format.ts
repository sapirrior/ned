const numberUnits: readonly {
  readonly threshold: number;
  readonly suffix: string;
  readonly decimals: number;
}[] = [
  { threshold: 1_000_000_000_000, suffix: "T", decimals: 2 },
  { threshold: 1_000_000_000, suffix: "B", decimals: 2 },
  { threshold: 1_000_000, suffix: "M", decimals: 2 },
  { threshold: 1_000, suffix: "k", decimals: 1 },
];

export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";

  for (const unit of numberUnits) {
    if (abs >= unit.threshold) {
      const scaled = (abs / unit.threshold)
        .toFixed(unit.decimals)
        .replace(/\.?0+$/, "");
      return `${sign}${scaled}${unit.suffix}`;
    }
  }

  return `${sign}${Math.round(abs)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

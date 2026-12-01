import { cn } from '../../lib/utils';

interface BrandMarkProps {
  compact?: boolean;
  className?: string;
}

export function BrandMark({ compact = false, className }: BrandMarkProps) {
  return (
    <span className={cn('inline-flex items-center gap-2.5 whitespace-nowrap shrink-0', className)}>
      <svg
        width="24"
        height="24"
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="shrink-0"
        aria-hidden="true"
      >
        <rect
          x="1"
          y="1"
          width="22"
          height="22"
          rx="6"
          fill="#161A26"
          stroke="rgba(255,255,255,0.14)"
        />
        <rect x="6" y="10" width="2" height="4" rx="1" fill="#818CF8" />
        <rect x="9.5" y="6.5" width="2" height="11" rx="1" fill="#6366F1" />
        <rect x="13" y="8.5" width="2" height="7" rx="1" fill="#A5B4FC" />
        <rect x="16.5" y="10.5" width="2" height="3" rx="1" fill="#10B981" />
      </svg>
      {!compact && (
        <span className="text-[15px] font-semibold tracking-tight text-white">
          ChatterBetter
        </span>
      )}
    </span>
  );
}

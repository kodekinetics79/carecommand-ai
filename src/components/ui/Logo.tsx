// CareCommand brand mark: a rounded square with a health pulse that ends in a
// node. Flat, one colour, crisp from 20px (sidebar) to 48px (sign-in).
export default function Logo({ size = 28, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" role="img" aria-label="CareCommand" className={className}>
      <rect data-part="badge" x="2" y="2" width="28" height="28" rx="9" fill="#0F766E" />
      <path data-part="pulse" d="M7 18 H11.2 L13 13.5 L16 21 L18.2 16.5 H21 L24 12.5" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="24" cy="12.5" r="1.7" fill="#FFFFFF" />
    </svg>
  );
}

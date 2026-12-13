/**
 * The API has no images, so generate a deterministic gradient + initials per product.
 * Pure function of `name`, so it renders the same on every visit.
 */
function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function ProductImage({ name, large = false }: { name: string; large?: boolean }) {
  const h = hash(name);
  const a = h % 360;
  const b = (a + 50) % 360;
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <div
      className={`product-image ${large ? "large" : ""}`}
      style={{ background: `linear-gradient(135deg, hsl(${a} 70% 60%), hsl(${b} 70% 45%))` }}
      role="img"
      aria-label={name}
    >
      {initials}
    </div>
  );
}

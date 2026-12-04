export function BrandSymbol({ size }: { size: number }) {
  return (
    <span
      className="brand-symbol"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}

export function BrandLogo() {
  return <span className="brand-logo" role="img" aria-label="Tanzin" />;
}

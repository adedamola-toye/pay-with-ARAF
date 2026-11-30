const normaliseName = (s: string) => s.toUpperCase().replace(/[^A-Z ]/g, '').split(/\s+/).filter(Boolean);

/** Name-based ownership confidence between a statement holder and the verified customer. */
export function ownershipConfidence(holder: string, first: string, last: string): 'HIGH' | 'MEDIUM' | 'MISMATCH' {
  const h = new Set(normaliseName(holder));
  const f = normaliseName(first).every((p) => h.has(p));
  const l = normaliseName(last).every((p) => h.has(p));
  return f && l ? 'HIGH' : f || l ? 'MEDIUM' : 'MISMATCH';
}


export type FdaOpenFdaNames = {
  brand_name?: string[];
  generic_name?: string[];
};

function normalizeName(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Accept only an exact normalized English brand/generic name, never a substring hit. */
export function hasExactFdaNameMatch(query: string, record: FdaOpenFdaNames | undefined): boolean {
  const queryKey = normalizeName(query);
  if (queryKey.length < 3) return false;
  const names = [...(record?.brand_name ?? []), ...(record?.generic_name ?? [])];
  return names.some(name => normalizeName(name) === queryKey);
}

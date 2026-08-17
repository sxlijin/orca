/** Byte accounting for the JSON array returned by files.listAll. */
export function serializedQuickOpenPathBytes(path: string): number {
  return Buffer.byteLength(JSON.stringify(path), 'utf8')
}

export function limitQuickOpenFilesBySerializedBytes(
  files: readonly string[],
  maxBytes: number
): string[] {
  const bounded: string[] = []
  let serializedBytes = 2 // []
  for (const path of files) {
    const nextBytes = serializedQuickOpenPathBytes(path) + (bounded.length === 0 ? 0 : 1)
    if (serializedBytes + nextBytes > maxBytes) {
      break
    }
    bounded.push(path)
    serializedBytes += nextBytes
  }
  return bounded
}

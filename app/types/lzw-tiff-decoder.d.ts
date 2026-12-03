declare module "lzw-tiff-decoder" {
  export function decompress(buffer: Uint8Array, maxUncompressedSize: number): Promise<Uint8Array>;
}

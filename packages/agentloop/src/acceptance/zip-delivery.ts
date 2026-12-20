import { createHash } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";
import type { RegistrationVersion } from "../runtime/artifact-registration.ts";

/** Validate the stored delivery, without extracting any paths to disk. Reject
 * duplicate names before an archive library can merge them. Bound actual output. */
export function verifyZipDelivery(data: Buffer, expected?: readonly RegistrationVersion[]) {
  let end = data.length - 22;
  const minimum = Math.max(0, end - 65535);
  while (end >= minimum && (data.readUInt32LE(end) !== 0x06054b50
    || end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--;
  if (end < minimum || data.readUInt32LE(end + 4)) throw new Error("Missing or unsupported ZIP directory");
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const start = at;
  if (!count || count > 4096 || data.readUInt16LE(end + 8) !== count || start + data.readUInt32LE(end + 12) !== end)
    throw new Error("Invalid ZIP directory or entry limit exceeded");
  const names = new Set<string>();
  const remaining = new Map(expected?.map(file => [file.path, file]));
  let total = 0, files = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) throw new Error("Invalid ZIP entry");
    const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10);
    const checksum = data.readUInt32LE(at + 16), packed = data.readUInt32LE(at + 20), size = data.readUInt32LE(at + 24);
    const length = data.readUInt16LE(at + 28), local = data.readUInt32LE(at + 42);
    const nameBytes = data.subarray(at + 46, at + 46 + length);
    const path = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
    const dir = path.endsWith("/");
    const type = data.readUInt16LE(at + 40) & 0xf000;
    if (!path || /[\\:\x00-\x1f]/u.test(path) || (dir ? path.slice(0, -1) : path).split("/").some(s => !s || s === "." || s === "..")
      || names.has(path) || (type && type !== (dir ? 0x4000 : 0x8000))) throw new Error("Unsafe or duplicate ZIP path: " + path);
    names.add(path);
    if ((flags & 1) || ![0, 8].includes(method) || local + 30 > start || data.readUInt32LE(local) !== 0x04034b50
      || data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method
      || data.readUInt16LE(local + 26) !== length || !data.subarray(local + 30, local + 30 + length).equals(nameBytes))
      throw new Error("Unsupported or inconsistent ZIP member: " + path);
    const offset = local + 30 + length + data.readUInt16LE(local + 28);
    total += size;
    if (offset + packed > start || total > 100 * 1024 * 1024 || (dir && size)) throw new Error("Invalid ZIP size or 100 MiB limit exceeded");
    if (!(flags & 8) && (data.readUInt32LE(local + 14) !== checksum || data.readUInt32LE(local + 18) !== packed
      || data.readUInt32LE(local + 22) !== size)) throw new Error("ZIP local header disagrees with directory: " + path);
    const compressed = data.subarray(offset, offset + packed);
    const bytes = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) });
    if (bytes.length !== size || crc32(bytes) !== checksum) throw new Error("Corrupt ZIP member: " + path);
    if (!dir) {
      files++;
      if (expected) {
        const file = remaining.get(path);
        if (!file) throw new Error("Unexpected ZIP member: " + path);
        if (file.bytes !== size || createHash("sha256").update(bytes).digest("hex") !== file.sha256)
          throw new Error("ZIP member differs from registered version: " + path);
        remaining.delete(path);
      }
    }
    at += 46 + length + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  if (at !== end || !files) throw new Error("Invalid ZIP directory or no files");
  if (remaining.size) throw new Error("Missing ZIP members: " + [...remaining.keys()].slice(0, 8).join(", "));
  return { files, uncompressedBytes: total, matchedRegisteredFiles: expected?.length };
}

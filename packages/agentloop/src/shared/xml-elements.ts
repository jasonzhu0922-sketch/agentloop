/** Internal format element names, not uploaded XPath expressions. Preserve
 * qualified opening/closing names and isolate self-closing elements so a
 * styled empty cell cannot consume its following populated sibling. */
export function qualifiedXmlElements(xml: string, name: string): Array<{ attributesText: string; content: string }> {
  if (!/^[A-Za-z_][\w.-]*$/u.test(name)) throw new TypeError("Expected an internal XML element name");
  const localName = name.replaceAll(".", "\\.");
  const pattern = new RegExp(`<((?:[A-Za-z_][\\w.-]*:)?${localName})(?=[\\s/>])([^>]*?)(?:/\\s*>|>([\\s\\S]*?)</\\1\\s*>)`, "g");
  return [...xml.matchAll(pattern)].map(match => ({ attributesText: match[2] ?? "", content: match[3] ?? "" }));
}

/** Decode exactly one XML layer, preserving escaped literal references and invalid input. */
export function decodeXml(value: string): string {
  const named: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  return value.replace(/&(lt|gt|quot|apos|amp|#x[\da-fA-F]+|#\d+);/gu, (raw, entity: string) => {
    if (!entity.startsWith("#")) return named[entity];
    const point = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point === 9 || point === 10 || point === 13 || point >= 0x20 && point <= 0xd7ff
      || point >= 0xe000 && point <= 0xfffd || point >= 0x10000 && point <= 0x10ffff
      ? String.fromCodePoint(point) : raw;
  });
}

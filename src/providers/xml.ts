/**
 * Just enough XML for S3 and WebDAV responses. Workers have no DOMParser, and both protocols
 * return small, well-formed documents whose element names we know. Matching is by local name,
 * so `D:href`, `d:href` and `href` are all "href" whatever namespace prefix the server chose.
 */

// A tag's name (an optional prefix and a local name), read at a fixed position.
const NAME = /[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?/y;

/**
 * The index just past the first `>` at or after `from` that is not inside a quoted attribute value
 * (an attribute value may hold `>`), or -1 when the document ends first or a quote never closes.
 * Each quoted value is skipped with one `indexOf`, so the scan reads each character once.
 */
function tagEnd(xml: string, from: number): number {
  for (let i = from; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    if (c === 0x3e) return i + 1; // >
    if (c === 0x22 || c === 0x27) {
      // " or '
      const close = xml.indexOf(xml[i]!, i + 1);
      if (close < 0) return -1;
      i = close;
    }
  }
  return -1;
}

/**
 * Inner XML of every element whose local name is `localName` (case-sensitive, any namespace
 * prefix), in document order. For nested same-name elements only the outermost is returned.
 * An empty element (`<x/>` or `<x></x>`) yields "". CDATA, comments, processing instructions and
 * doctypes are skipped whole, and a `<` that starts none of these or a tag is text.
 *
 * The scan moves forward only, each closer found with one `indexOf` (audit B L3: a body full of
 * openers that never close made a regex tokenizer rescan to the end once per opener). A construct
 * that never closes ends the scan: in XML it would hold the rest of the document, so the elements
 * before it are returned and nothing after it is read.
 */
export function xmlElements(xml: string, localName: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let pos = 0;
  for (let lt = xml.indexOf("<", pos); lt >= 0; lt = xml.indexOf("<", pos)) {
    let end: number;
    if (xml.startsWith("<![CDATA[", lt)) end = closeAfter(xml, "]]>", lt + 9);
    else if (xml.startsWith("<!--", lt)) end = closeAfter(xml, "-->", lt + 4);
    else if (xml.startsWith("<?", lt)) end = closeAfter(xml, "?>", lt + 2);
    else if (xml.startsWith("<!", lt)) end = tagEnd(xml, lt + 2); // doctype
    else {
      const closing = xml.charCodeAt(lt + 1) === 0x2f; // /
      NAME.lastIndex = lt + (closing ? 2 : 1);
      const qname = NAME.exec(xml)?.[0];
      if (qname === undefined) {
        pos = lt + 1; // not a tag: text
        continue;
      }
      end = tagEnd(xml, NAME.lastIndex);
      if (end < 0) break;
      pos = end;
      const colon = qname.indexOf(":");
      if ((colon < 0 ? qname : qname.slice(colon + 1)) !== localName) continue;
      // A `/` just before the `>` is outside any quoted value: tagEnd stops only at a bare `>`.
      const empty = !closing && xml.charCodeAt(end - 2) === 0x2f;
      if (closing) {
        if (depth === 0) continue; // stray end tag
        depth--;
        if (depth === 0) out.push(xml.slice(start, lt));
      } else if (empty) {
        if (depth === 0) out.push("");
      } else {
        if (depth === 0) start = end;
        depth++;
      }
      continue;
    }
    if (end < 0) break;
    pos = end; // CDATA, comment, PI, doctype
  }
  return out;
}

/** The index just past the first `closer` at or after `from`, or -1. */
function closeAfter(xml: string, closer: string, from: number): number {
  const at = xml.indexOf(closer, from);
  return at < 0 ? -1 : at + closer.length;
}

/**
 * Text of the first `localName` element: entities decoded, CDATA sections unwrapped (their
 * contents verbatim), whitespace kept. null when there is no such element. A CDATA opener with no
 * closer after it is text, as is everything after it.
 */
export function xmlText(xml: string, localName: string): string | null {
  const inner = xmlElements(xml, localName)[0];
  if (inner === undefined) return null;
  let out = "";
  let last = 0;
  for (let open = inner.indexOf("<![CDATA["); open >= 0; open = inner.indexOf("<![CDATA[", last)) {
    const close = inner.indexOf("]]>", open + 9);
    if (close < 0) break;
    out += decodeXmlEntities(inner.slice(last, open)) + inner.slice(open + 9, close);
    last = close + 3;
  }
  return out + decodeXmlEntities(inner.slice(last));
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes `&amp; &lt; &gt; &quot; &apos; &#NN; &#xHH;` in one pass; anything else is left as is. */
export function decodeXmlEntities(s: string): string {
  return s.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#[xX]([0-9a-fA-F]+));/g, (whole, name, dec, hex) => {
    if (name !== undefined) return NAMED[name as string]!;
    const cp = dec !== undefined ? Number.parseInt(dec as string, 10) : Number.parseInt(hex as string, 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
  });
}

/** Escapes text for an element body or a quoted attribute value. */
export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" }[c]};`);
}

import { describe, expect, it } from "vitest";
import { decodeXmlEntities, escapeXml, xmlElements, xmlText } from "../../../src/providers/xml.js";

const LIST_BUCKET = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>bucket</Name>
  <Prefix>photos/</Prefix>
  <KeyCount>3</KeyCount>
  <MaxKeys>1000</MaxKeys>
  <Delimiter>/</Delimiter>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=</NextContinuationToken>
  <Contents>
    <Key>photos/a &amp; b.jpg</Key>
    <LastModified>2026-10-01T12:00:00.000Z</LastModified>
    <ETag>&quot;9b2cf535f27731c974343645a3985328&quot;</ETag>
    <Size>12</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
  <Contents>
    <Key>photos/rocket &#x1F680;.png</Key>
    <LastModified>2026-10-02T12:00:00.000Z</LastModified>
    <ETag>"0123456789abcdef0123456789abcdef-3"</ETag>
    <Size>15728640</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
  <CommonPrefixes>
    <Prefix>photos/2025/</Prefix>
  </CommonPrefixes>
</ListBucketResult>`;

const MULTISTATUS = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:oc="http://owncloud.org/ns">
  <D:response>
    <D:href>/dav/docs/</D:href>
    <D:propstat>
      <D:prop>
        <D:resourcetype><D:collection/></D:resourcetype>
        <D:getlastmodified>Wed, 21 Oct 2026 07:28:00 GMT</D:getlastmodified>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
  <d:response xmlns:d="DAV:">
    <d:href>/dav/docs/report%20%231.pdf</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype/>
        <d:getcontentlength>2048</d:getcontentlength>
        <d:getetag>"abc"</d:getetag>
        <oc:getcontentlength-extra>ignored</oc:getcontentlength-extra>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</D:multistatus>`;

describe("xmlElements", () => {
  it("returns the inner XML of every matching element in an S3 listing", () => {
    const contents = xmlElements(LIST_BUCKET, "Contents");
    expect(contents).toHaveLength(2);
    expect(xmlText(contents[0]!, "Key")).toBe("photos/a & b.jpg");
    expect(xmlText(contents[1]!, "Key")).toBe("photos/rocket 🚀.png");
    expect(xmlText(contents[1]!, "Size")).toBe("15728640");
    const prefixes = xmlElements(LIST_BUCKET, "CommonPrefixes");
    expect(prefixes).toHaveLength(1);
    expect(xmlText(prefixes[0]!, "Prefix")).toBe("photos/2025/");
  });

  it("ignores namespace prefixes, upper- or lower-case", () => {
    const responses = xmlElements(MULTISTATUS, "response");
    expect(responses).toHaveLength(2);
    expect(xmlText(responses[0]!, "href")).toBe("/dav/docs/");
    expect(xmlElements(responses[0]!, "collection")).toEqual([""]);
    expect(xmlText(responses[1]!, "href")).toBe("/dav/docs/report%20%231.pdf");
    expect(xmlElements(responses[1]!, "collection")).toEqual([]);
    expect(xmlElements(responses[1]!, "resourcetype")).toEqual([""]);
    expect(xmlText(responses[1]!, "getetag")).toBe('"abc"');
  });

  it("does not match elements whose local name merely starts with the name", () => {
    const responses = xmlElements(MULTISTATUS, "response");
    expect(xmlElements(responses[1]!, "getcontentlength")).toEqual(["2048"]);
    expect(xmlElements(LIST_BUCKET, "Prefix")).toEqual(["photos/", "photos/2025/"]);
    expect(xmlElements("<a:Keys>1</a:Keys><Key>2</Key>", "Key")).toEqual(["2"]);
  });

  it("returns only the outermost of nested same-name elements", () => {
    expect(xmlElements("<x><x>in</x></x><x>2</x>", "x")).toEqual(["<x>in</x>", "2"]);
  });

  it("is not fooled by tags inside CDATA, comments or attribute values", () => {
    const xml = `<r><!-- <Key>no</Key> --><Key attr="a>b"><![CDATA[<Key>raw</Key>]]></Key></r>`;
    expect(xmlElements(xml, "Key")).toEqual(["<![CDATA[<Key>raw</Key>]]>"]);
    expect(xmlText(xml, "Key")).toBe("<Key>raw</Key>");
  });

  it("keeps a `>` or `/>` inside a quoted attribute value, and reads `<x/>` after a quoted slash", () => {
    expect(xmlElements(`<r><Key a='/>' b="x/">1</Key><Key c="/"/></r>`, "Key")).toEqual(["1", ""]);
  });

  it("skips a `<` that starts no tag, as text", () => {
    expect(xmlElements("<r>< Key><Key>1</Key>< /Key></r>", "Key")).toEqual(["1"]);
  });

  // Audit B L3: a construct that never closes ends the scan (in XML it would hold the rest of the
  // document), so the elements before it are returned and nothing after it is read.
  it.each([
    ["CDATA", "<![CDATA[<Key>2</Key>"],
    ["comment", "<!-- <Key>2</Key>"],
    ["processing instruction", "<? <Key>2</Key>"],
    ["doctype", '<!DOCTYPE x "<Key>2</Key>'],
    ["tag", "<a b='<Key>2</Key>"],
  ])("stops at an unterminated %s and returns the elements before it", (_kind, tail) => {
    expect(xmlElements(`<r><Key>1</Key>${tail}`, "Key")).toEqual(["1"]);
  });

  it("reads a hostile body with thousands of unterminated openers (audit B L3)", () => {
    for (const opener of ["<![CDATA[>", "<!--", "<?", "<a '", '<!"']) {
      expect(xmlElements(`<Key>1</Key>${opener.repeat(20_000)}`, "Key")).toEqual(["1"]);
    }
  });
});

describe("xmlText", () => {
  it("returns null when absent", () => {
    expect(xmlText(LIST_BUCKET, "NoSuch")).toBeNull();
  });

  it("decodes entities and unwraps CDATA, keeping whitespace", () => {
    expect(xmlText("<Key>  a &lt;b&gt; </Key>", "Key")).toBe("  a <b> ");
    expect(xmlText("<Key>x<![CDATA[&amp; stays]]>&amp;y</Key>", "Key")).toBe("x&amp; stays&y");
    expect(xmlText("<e/>", "e")).toBe("");
  });

  it("keeps an unterminated CDATA opener inside an element as text", () => {
    expect(xmlText("<Key><!-- <![CDATA[ -->a</Key>", "Key")).toBe("<!-- <![CDATA[ -->a");
  });

  it("returns the first match", () => {
    expect(xmlText(LIST_BUCKET, "LastModified")).toBe("2026-10-01T12:00:00.000Z");
    expect(xmlText(LIST_BUCKET, "ETag")).toBe('"9b2cf535f27731c974343645a3985328"');
  });
});

describe("decodeXmlEntities", () => {
  it("decodes the five named entities and numeric references", () => {
    expect(decodeXmlEntities("&amp;&lt;&gt;&quot;&apos;")).toBe(`&<>"'`);
    expect(decodeXmlEntities("&#65;&#x42;&#x1F680;")).toBe("AB🚀");
  });

  it("does not double-decode and leaves unknown or invalid references alone", () => {
    expect(decodeXmlEntities("&amp;lt;")).toBe("&lt;");
    expect(decodeXmlEntities("&nbsp; &#xFFFFFFF; & x")).toBe("&nbsp; &#xFFFFFFF; & x");
  });
});

describe("escapeXml", () => {
  it("escapes text so decodeXmlEntities restores it", () => {
    const s = `a&b<c>"d"'e' 🚀`;
    expect(escapeXml(s)).toBe("a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos; 🚀");
    expect(decodeXmlEntities(escapeXml(s))).toBe(s);
  });
});

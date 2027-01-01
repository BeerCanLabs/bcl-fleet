"""Reads the text of one Word or PowerPoint file, for portal/src/intake/prd-file.ts.

Usage: python3 -I -B read-office.py docx|pptx <the most characters of text>, with the file on stdin.
Answers one JSON object: {"text": <markdown>, "unread": {<what was seen and not read>: <how many>}}, or {"refused": <why>}.

The file is untrusted. It is never unpacked to a disk, its names are only looked up in the archive, what it links to is
not opened, and its macros are data nobody runs. An Office file never has a document type declaration, so XML with one is
refused: without it there are no entities to expand or to fetch. The caller limits the time and the memory.
"""
import io
import json
import posixpath
import re
import sys
import zipfile
from collections import Counter
from xml.parsers import expat

MOST_ENTRIES = 5_000
#: Unpacked, by what the archive says of itself. No more than that is ever unpacked of an entry.
MOST_UNPACKED = 200_000_000
#: XML that is really read: in all, and how many times smaller it may have been.
MOST_XML = 60_000_000
MOST_RATIO = 200
RATIO_FROM = 1_000_000
MOST_DEPTH = 200

#: By the end of the address, so that the strict form of the standard, which has other addresses, reads the same.
PREFIXES = {
    "wordprocessingml/main": "w", "wordprocessingml/2006/main": "w", "drawingml/main": "a", "drawingml/2006/main": "a",
    "presentationml/main": "p", "presentationml/2006/main": "p", "officeDocument/relationships": "r", "officeDocument/2006/relationships": "r",
    "drawingml/picture": "pic", "drawingml/2006/picture": "pic", "drawingml/chart": "c", "drawingml/2006/chart": "c", "drawing/2014/chartex": "c",
    "drawingml/diagram": "dgm", "drawingml/2006/diagram": "dgm", "officeDocument/math": "m", "officeDocument/2006/math": "m",
    "markup-compatibility/2006": "mc", "office:office": "o", "com:vml": "v", "package/2006/relationships": "rel", "package/2006/content-types": "ct",
}
HEADING = re.compile(r"heading ([1-9])$")


class Refused(Exception):
    pass


class Node:
    __slots__ = ("tag", "at", "kids", "text")

    def __init__(self, tag, at):
        self.tag, self.at, self.kids, self.text = tag, at, [], ""

    def first(self, *path):
        """The first element at a path of tags below this one."""
        node = self
        for tag in path:
            node = next((k for k in node.kids if k.tag == tag), None)
            if node is None:
                return None
        return node

    def all(self, *tags):
        """Every element with one of these tags below this one, in order."""
        stack = self.kids[::-1]
        while stack:
            node = stack.pop()
            if node.tag in tags:
                yield node
            stack.extend(reversed(node.kids))

    def val(self, *path, name="w:val"):
        node = self.first(*path)
        return None if node is None else node.at.get(name, "")


def parse(data):
    def short(name):
        where, _, local = name.rpartition(" ")
        if where not in known:
            known[where] = next((p for end, p in PREFIXES.items() if where.endswith(end)), "") if where else None
        return local if known[where] is None else f"{known[where]}:{local}"

    def start(name, attributes):
        if len(stack) > MOST_DEPTH:
            raise Refused("damaged")
        node = Node(short(name), {short(k): v for k, v in attributes.items()} if attributes else {})
        stack[-1].kids.append(node)
        stack.append(node)

    def text(chars):
        if stack[-1].tag in ("w:t", "a:t", "m:t"):
            stack[-1].text += chars

    def doctype(*_):
        raise Refused("damaged")

    known, root = {}, Node("", {})
    stack = [root]
    parser = expat.ParserCreate(namespace_separator=" ")
    parser.StartDoctypeDeclHandler = parser.EntityDeclHandler = doctype
    parser.StartElementHandler, parser.EndElementHandler, parser.CharacterDataHandler = start, lambda _: stack.pop(), text
    parser.buffer_text = True
    parser.Parse(data, True)
    return root.kids[0]


class Package:
    """The parts of an Office file."""

    def __init__(self, data):
        self.zip = zipfile.ZipFile(io.BytesIO(data))
        entries = self.zip.infolist()
        if len(entries) > MOST_ENTRIES or sum(e.file_size for e in entries) > MOST_UNPACKED:
            raise Refused("bomb")
        if any(e.flag_bits & 1 for e in entries):
            raise Refused("locked")
        self.entries = {e.filename.lstrip("/").lower(): e for e in entries}
        self.read = 0

    def xml(self, name):
        entry = self.entries.get(name.lower())
        if entry is None:
            return None
        size = entry.file_size
        self.read += size
        if self.read > MOST_XML or (size > RATIO_FROM and size > MOST_RATIO * max(1, entry.compress_size)):
            raise Refused("bomb")
        with self.zip.open(entry) as part:
            data = part.read(size + 1)
        if len(data) > size:
            raise Refused("damaged")
        return parse(data)

    def links(self, name):
        """What a part points to: {id: (kind, where, is it outside the file)}."""
        folder, base = posixpath.split(name)
        found = self.xml(posixpath.join(folder, "_rels", base + ".rels"))
        out = {}
        for r in found.all("rel:Relationship") if found else ():
            where, outside = r.at.get("Target", ""), r.at.get("TargetMode") == "External"
            if not outside:
                where = posixpath.normpath(where.lstrip("/") if where.startswith("/") else posixpath.join(folder, where))
            out[r.at.get("Id")] = (r.at.get("Type", "").rpartition("/")[2], where, outside)
        return out

    def main(self, kind):
        """The name of the document itself, when the file is of this kind."""
        name = next((where for what, where, outside in self.links("").values() if what == "officeDocument" and not outside), None)
        types = self.xml("[Content_Types].xml")
        if name is None or types is None:
            raise Refused("type")
        said = next((t.at.get("ContentType", "") for t in types.all("ct:Override") if t.at.get("PartName", "").lstrip("/").lower() == name.lower()), "")
        if "macroEnabled" in said:
            raise Refused("macros")
        if {"docx": "wordprocessingml", "pptx": "presentationml"}[kind] not in said:
            raise Refused("type")
        return name


def link(text, where):
    """Text that leads somewhere outside the file."""
    return f"[{text}]({where})" if text.strip() and re.match(r"(https?|mailto):", where) and where.removeprefix("mailto:") not in text and "\n" not in text else text


def cell(text):
    return re.sub(r"\s*\n\s*", " / ", text.strip()).replace("|", "\\|")


def table(rows):
    """Rows as markdown. A table of one cell is a box around text."""
    rows = [row for row in rows if any(c.strip() for c in row)]
    if not rows:
        return ""
    if len(rows) == 1 and len(rows[0]) == 1:
        return rows[0][0].strip()
    wide = max(map(len, rows))
    lines = ["| " + " | ".join([*map(cell, row), *[""] * (wide - len(row))]) + " |" for row in rows]
    return "\n".join([lines[0], "|" + " --- |" * wide, *lines[1:]])


def item(text, level, mark):
    pad = "  " * level
    return pad + mark + " " + text.replace("\n", "\n" + pad + " " * (len(mark) + 1))


class Writer:
    """Blocks of markdown with a blank line between them, and none inside a list."""

    def __init__(self, most):
        self.out, self.size, self.most, self.listed = [], 0, most, False

    def add(self, text, listed=False):
        if not text.strip():
            return
        text = text.rstrip() if listed else text.strip()
        self.out.append(("\n" if listed and self.listed else "\n\n" if self.out else "") + text)
        self.listed = listed
        self.size += len(self.out[-1])
        if self.size > self.most:
            raise Refused("long")

    def text(self):
        return "".join(self.out)


class Word:
    def __init__(self, package, most):
        self.package, self.unread, self.most = package, Counter(), most
        self.name = package.main("docx")
        self.links = package.links(self.name)
        self.counts, self.notes, self.boxes = {}, [], []
        self.styles = {}
        for s in self.part("styles").all("w:style"):
            self.styles[s.at.get("w:styleId")] = s
        lists = self.part("numbering")
        kinds = {a.at.get("w:abstractNumId"): {l.at.get("w:ilvl"): (l.val("w:numFmt"), l.val("w:start") or "1") for l in a.all("w:lvl")} for a in lists.all("w:abstractNum")}
        self.lists = {n.at.get("w:numId"): kinds.get(n.val("w:abstractNumId"), {}) for n in lists.all("w:num")}

    def part(self, kind):
        """The part of a kind the document points to, or an empty one."""
        name = next((where for what, where, outside in self.links.values() if what == kind and not outside), None)
        return (self.package.xml(name) if name else None) or Node("", {})

    def style(self, paragraph):
        """The paragraph's own settings, then those of its style and of each style that one is based on."""
        own = paragraph.first("w:pPr") or Node("", {})
        yield "", own
        at, seen = own.val("w:pStyle"), set()
        if at and at not in self.styles:
            # Small programs write no list of styles. Word's own ids are the names without the space, such as "Heading1".
            yield re.sub(r"(\d)$", r" \1", at.lower()), Node("", {})
        while at in self.styles and at not in seen:
            seen.add(at)
            style = self.styles[at]
            yield (style.val("w:name") or "").lower(), style.first("w:pPr") or Node("", {})
            at = style.val("w:basedOn")

    def document(self):
        body = self.package.xml(self.name)
        body = body and body.first("w:body")
        if body is None:
            raise Refused("damaged")
        out = Writer(self.most)
        self.blocks(body, out)
        for kind in ("footnote", "endnote"):
            told = {n.at.get("w:id"): n for n in self.part(kind + "s").all("w:" + kind)} if any(k == kind for _, k, _ in self.notes) else {}
            for mark, _, n in [x for x in self.notes if x[1] == kind and x[2] in told]:
                inner = Writer(self.most)
                self.blocks(told[n], inner)
                out.add(f"{mark}: {inner.text()}")
        kinds = {what for what, _, _ in self.links.values()}
        if "comments" in kinds:
            self.unread["comments"] += sum(1 for _ in self.part("comments").all("w:comment"))
        for what, where, outside in self.links.values():
            if what in ("header", "footer") and not outside and any(t.text.strip() for t in (self.package.xml(where) or Node("", {})).all("w:t")):
                self.unread["headers"] = 1
        return out.text()

    def blocks(self, parent, out):
        for node in parent.kids:
            if node.tag == "w:p":
                self.paragraph(node, out)
            elif node.tag == "w:tbl":
                out.add(table(self.rows(node)))
            elif node.tag == "w:sdt":
                # The table of contents says every heading once more.
                if (node.val("w:sdtPr", "w:docPartObj", "w:docPartGallery") or "") != "Table of Contents":
                    self.blocks(node.first("w:sdtContent") or Node("", {}), out)
            elif node.tag in ("w:ins", "w:moveTo", "w:customXml"):
                self.blocks(node, out)
            elif node.tag == "mc:AlternateContent":
                self.blocks(node.first("mc:Choice") or node.first("mc:Fallback") or Node("", {}), out)
            elif node.tag in ("w:altChunk", "w:subDoc"):
                self.unread["embedded"] += 1
            elif node.tag in ("w:del", "w:moveFrom"):
                self.unread["changes"] = 1

    def rows(self, node):
        out = []
        for row in node.kids:
            if row.tag in ("w:ins", "w:customXml", "w:sdt", "w:sdtContent"):
                out += self.rows(row)
            if row.tag != "w:tr":
                continue
            if row.first("w:trPr", "w:del"):
                self.unread["changes"] = 1
                continue
            out.append(self.cells(row))
        return out

    def cells(self, row):
        out = []
        for c in row.kids:
            if c.tag in ("w:customXml", "w:sdt", "w:sdtContent"):
                out += self.cells(c)
            if c.tag != "w:tc":
                continue
            inner = Writer(self.most)
            # A table in a cell: its rows, with its cells side by side.
            self.blocks(Node2(c, [Node2(k, [para(", ".join(filter(None, map(str.strip, r)))) for r in self.rows(k)]) if k.tag == "w:tbl" else k for k in c.kids]), inner)
            out.append("" if c.first("w:tcPr", "w:vMerge") and c.val("w:tcPr", "w:vMerge") != "restart" else inner.text())
            out += [""] * (number(c.val("w:tcPr", "w:gridSpan"), 1, 100) - 1)
        return out

    def paragraph(self, node, out):
        text = self.inline(node).strip()
        boxes, self.boxes = self.boxes, []
        heading = level = numbered = None
        for name, settings in self.style(node):
            if re.match(r"toc \d", name):
                return
            if heading is None:
                found = HEADING.match(name)
                outline = settings.val("w:outlineLvl")
                heading = int(found[1]) if found else 1 if name == "title" else number(outline, 9, 9) + 1 if outline else None
            if numbered is None:
                numbered = settings.val("w:numPr", "w:numId")
            if level is None:
                # Word's own styles for a list in a list, such as "List Bullet 2", say it only in their name.
                deep = re.match(r"list (?:bullet|number) ([2-5])$", name)
                level = str(int(deep[1]) - 1) if deep else settings.val("w:numPr", "w:ilvl")
        if text and heading is not None and heading < 10:
            out.add("#" * min(heading, 6) + " " + re.sub(r"\s*\n\s*", " ", text))
        elif text and numbered in self.lists:
            out.add(item(text, number(level, 0, 8), self.mark(numbered, number(level, 0, 8))), True)
        else:
            out.add(text)
        for box in boxes:
            self.blocks(box, out)

    def mark(self, of, level):
        kind, first = self.lists[of].get(str(level), ("bullet", "1"))
        if kind in ("bullet", "none", None):
            return "-"
        counts = self.counts.setdefault(of, {})
        counts[level] = counts.get(level, number(first, 1, 100_000) - 1) + 1
        for deeper in [n for n in counts if n > level]:
            del counts[deeper]
        return f"{counts[level]}."

    def inline(self, node):
        out = []
        for k in node.kids:
            if k.tag == "w:r":
                out.append(self.run(k))
            elif k.tag == "w:hyperlink":
                _, where, outside = self.links.get(k.at.get("r:id"), ("", "", False))
                text = self.inline(k)
                out.append(link(text, where) if outside else text)
            elif k.tag in ("w:del", "w:moveFrom"):
                self.unread["changes"] = 1
            elif k.tag in ("m:oMath", "m:oMathPara"):
                out.append("".join(t.text for t in k.all("m:t")))
            elif k.tag == "mc:AlternateContent":
                out.append(self.inline(k.first("mc:Choice") or k.first("mc:Fallback") or Node("", {})))
            elif k.tag in ("w:ins", "w:moveTo", "w:smartTag", "w:sdt", "w:sdtContent", "w:fldSimple", "w:customXml", "w:dir", "w:bdo"):
                out.append(self.inline(k))
        return "".join(out)

    def run(self, run):
        if run.first("w:rPr", "w:vanish") and run.val("w:rPr", "w:vanish") not in ("0", "false"):
            if run.first("w:t"):
                self.unread["hidden"] = 1
            return ""
        out = []
        for k in run.kids:
            if k.tag == "w:t":
                out.append(k.text)
            elif k.tag in ("w:br", "w:cr"):
                out.append("\n")
            elif k.tag == "w:tab":
                out.append("\t")
            elif k.tag == "w:noBreakHyphen":
                out.append("-")
            elif k.tag in ("w:footnoteReference", "w:endnoteReference"):
                n, kind = k.at.get("w:id", ""), k.tag[2:-9]
                mark = f"[^{'e' if kind == 'endnote' else ''}{n}]"
                self.notes.append((mark, kind, n))
                out.append(mark)
            elif k.tag in ("w:drawing", "w:pict", "w:object", "mc:AlternateContent"):
                self.boxes += seen(Node2(k, [k]), self.unread)
        text = "".join(out)
        struck = any(run.first("w:rPr", s) and run.val("w:rPr", s) not in ("0", "false") for s in ("w:strike", "w:dstrike"))
        return f"~~{text}~~" if struck and text.strip() else text


def Node2(like, kids):
    """The same element with other children."""
    node = Node(like.tag, like.at)
    node.kids = kids
    return node


def para(text):
    t = Node("w:t", {})
    t.text = text
    return Node2(Node("w:p", {}), [Node2(Node("w:r", {}), [t])])


def number(text, otherwise, most):
    return min(int(text), most) if text and re.fullmatch(r"\d{1,9}", text) else otherwise


def seen(node, unread):
    """Counts what is no text in a drawing, and gives the boxes with text in it."""
    boxes = []
    for k in node.kids:
        if k.tag == "mc:AlternateContent":
            boxes += seen(k.first("mc:Choice") or k.first("mc:Fallback") or Node("", {}), unread)
        elif k.tag == "w:txbxContent":
            boxes.append(k)
        elif k.tag in ("w:object", "o:OLEObject", "p:oleObj"):
            unread["embedded"] += 1
        elif k.tag in ("pic:pic", "v:imagedata", "p:pic"):
            unread["pictures"] += 1
        elif k.tag == "c:chart":
            unread["charts"] += 1
        elif k.tag == "dgm:relIds":
            unread["diagrams"] += 1
        else:
            boxes += seen(k, unread)
    return boxes


class Slides:
    def __init__(self, package, most):
        self.package, self.unread, self.most = package, Counter(), most
        self.name = package.main("pptx")
        self.links = {}

    def document(self):
        whole = self.package.xml(self.name)
        if whole is None:
            raise Refused("damaged")
        links, out, words = self.package.links(self.name), Writer(self.most), False
        for n, one in enumerate(whole.all("p:sldId"), 1):
            name = links.get(one.at.get("r:id"), ("", "", True))[1]
            slide = self.package.xml(name)
            if slide is None:
                raise Refused("damaged")
            self.links = self.package.links(name)
            shapes = slide.first("p:cSld", "p:spTree") or Node("", {})
            title = next((s for s in shapes.all("p:sp") if self.holds(s) in ("title", "ctrTitle")), None)
            said = re.sub(r"\s+", " ", self.plain(title)) if title else ""
            hidden = slide.at.get("show") in ("0", "false")
            inner = Writer(self.most)
            self.shapes(shapes, inner, title)
            notes = Writer(self.most)
            for kind, where, outside in list(self.links.values()):
                if outside:
                    continue
                if kind == "notesSlide":
                    page = self.package.xml(where) or Node("", {})
                    for s in page.all("p:sp"):
                        if self.holds(s) == "body":
                            self.paragraphs(s.first("p:txBody"), notes, False)
                elif kind == "comments":
                    self.unread["comments"] += sum(1 for _ in (self.package.xml(where) or Node("", {})).all("p:cm", ":cm"))
            words = words or bool(said or inner.out or notes.out)
            out.add(f"## Slide {n}{f': {said}' if said else ''}{' (hidden)' if hidden else ''}")
            out.add(inner.text())
            if notes.out:
                out.add("Speaker notes:")
                out.add(notes.text())
        return out.text() if words else ""

    @staticmethod
    def holds(shape):
        """What a placeholder is for, "" for one that does not say, None for a shape that is none."""
        for how in ("p:nvSpPr", "p:nvPicPr", "p:nvGraphicFramePr"):
            place = shape.first(how, "p:nvPr", "p:ph")
            if place:
                return place.at.get("type", "")
        return None

    def shapes(self, tree, out, title):
        for s in tree.kids:
            if s.tag == "p:grpSp":
                self.shapes(s, out, title)
            elif s.tag == "mc:AlternateContent":
                self.shapes(s.first("mc:Choice") or s.first("mc:Fallback") or Node("", {}), out, title)
            elif s.tag == "p:graphicFrame":
                rows = next(s.all("a:tbl"), None)
                if rows:
                    out.add(table([self.cells(r) for r in rows.all("a:tr")]))
                else:
                    seen(s, self.unread)
            elif s.tag == "p:pic":
                self.unread["pictures"] += 1
            elif s.tag == "p:contentPart":
                self.unread["pictures"] += 1
            elif s.tag == "p:sp" and s is not title:
                holds = self.holds(s)
                if holds not in ("dt", "ftr", "sldNum", "hdr"):
                    self.paragraphs(s.first("p:txBody"), out, holds in ("", "body", "obj"))

    def cells(self, row):
        out = []
        for c in row.all("a:tc"):
            merged = c.at.get("hMerge") in ("1", "true") or c.at.get("vMerge") in ("1", "true")
            out.append("" if merged else "\n".join(filter(None, (self.line(p).strip() for p in c.all("a:p")))))
        return out

    def plain(self, shape):
        return " ".join(filter(None, (self.line(p).strip() for p in shape.all("a:p"))))

    def paragraphs(self, body, out, listed):
        counts = {}
        for p in body.all("a:p") if body else ():
            text = self.line(p).strip()
            how = p.first("a:pPr") or Node("", {})
            level = number(how.at.get("lvl"), 0, 8)
            numbers = how.first("a:buAutoNum")
            marked = (listed or how.first("a:buChar") or numbers) and not how.first("a:buNone")
            counts = {n: c for n, c in counts.items() if n < level or (n == level and numbers)}
            if not text:
                continue
            if numbers:
                counts[level] = counts.get(level, number(numbers.at.get("startAt"), 1, 100_000) - 1) + 1
            out.add(item(text, level, f"{counts[level]}." if numbers else "-") if marked else text, bool(marked))

    def line(self, p):
        out = []
        for k in p.kids:
            if k.tag == "a:br":
                out.append("\n")
            elif k.tag in ("a:r", "a:fld"):
                text = "".join(t.text for t in k.kids if t.tag == "a:t")
                to = k.first("a:rPr", "a:hlinkClick")
                _, where, outside = self.links.get(to.at.get("r:id"), ("", "", False)) if to else ("", "", False)
                text = link(text, where) if outside else text
                out.append(f"~~{text}~~" if text.strip() and (k.first("a:rPr") or Node("", {})).at.get("strike", "noStrike") != "noStrike" else text)
            else:
                out += [t.text for t in k.all("m:t")]
        return "".join(out)


def main():
    kind, most = sys.argv[1], int(sys.argv[2])
    try:
        package = Package(sys.stdin.buffer.read())
        reader = {"docx": Word, "pptx": Slides}[kind](package, most)
        answer = {"text": reader.document(), "unread": {k: n for k, n in reader.unread.items() if n}}
    except Refused as why:
        answer = {"refused": str(why)}
    except MemoryError:
        answer = {"refused": "heavy"}
    except Exception:  # noqa: BLE001  an untrusted file can be wrong in any way
        answer = {"refused": "damaged"}
    json.dump(answer, sys.stdout)


main()

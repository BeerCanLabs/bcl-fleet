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
OFF = ("0", "false", "off")
#: Stands where the file has a sign nobody can tell without its font.
UNKNOWN = "\ufffd"


def signs(*runs):
    """{code: sign}, from a first code and the signs from there on. A space is a code without a sign that is known."""
    return {first + n: sign for first, row in runs for n, sign in enumerate(row) if sign != " "}


SYMBOL = {0x20: " ", **signs(
    (0x21, "!∀#∃%&∋()*+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_ αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}~"),
    (0xA0, "€ϒ′≤/∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…  ↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑"), (0xF1, "〉∫"))}
WINGDINGS = {0x20: " ", **signs(
    (0x45, "☜☞"), (0x4A, "☺ ☹"), (0x6C, "●"), (0x6E, "■□"), (0x71, "❑❒"), (0x75, "◆❖"), (0x78, "☒"), (0x80, "⓪①②③④⑤⑥⑦⑧⑨⑩⓿❶❷❸❹❺❻❼❽❾❿"), (0x9E, "·•"),
    (0xA7, "▪□"), (0xAB, "★"), (0xD8, "➢"), (0xDF, "←→↑↓↖↗↙↘←→↑↓↖↗↙↘⇦⇨⇧⇩⇔"), (0xFB, "✗✓☒☑"))}
#: The fonts whose letters are signs: the file keeps only the place of the sign in the font.
SIGN_FONTS = {"symbol": SYMBOL, "symbolmt": SYMBOL, "symbol mt": SYMBOL, "wingdings": WINGDINGS, "wingdings 2": signs((0x4F, "✗✓☒☑"), (0xA3, "☐"))}
PRIVATE = re.compile("[\ue000-\uf8ff\U000f0000-\U0010ffff]")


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
        if stack[-1].tag in ("w:t", "a:t", "m:t", "w:instrText"):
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


def sign(code, font, unread):
    """One sign of a font. A font of signs has its places at F000 or from 0 on."""
    known = SIGN_FONTS.get((font or "").strip().lower())
    place = code - 0xF000 if 0xF000 <= code <= 0xF0FF else code
    said = known.get(place) if known and place <= 0xFF else None if code < 0x20 or code > 0x10FFFF or 0xD800 <= code < 0xE000 or PRIVATE.match(chr(code)) else chr(code)
    if said is None:
        unread["signs"] += 1
    return said or UNKNOWN


def readable(text, font, unread, signs_only=False):
    """Text in which every letter means the same without its font. In a font of signs some programs write the letter at the
    place of the sign, such as "à" for the arrow of Wingdings."""
    if (font or "").lower() in SIGN_FONTS and (signs_only or all("\x80" <= c <= "\xff" or c.isspace() for c in text)):
        return "".join(c if c.isspace() else sign(ord(c), font, unread) for c in text)
    return PRIVATE.sub(lambda c: sign(ord(c[0]), font, unread), text)


#: What stands around raised and lowered text until its line is whole. XML can hold none of these.
RAISED, LOWERED, BACK = "\x01", "\x02", "\x03"
SCRIPT = re.compile(f"([{RAISED}{LOWERED}])([^{BACK}]*){BACK}")
ONE_THING = re.compile(r"[-+−–]?(?:\d+(?:[.,]\d+)*|[^\W\d_]+)|[-+−–]")


def touch(before, after):
    """A space, when two pieces that are apart in the file would become one number or one word."""
    a, b = before[-1:], after[:1]
    return " " if (a.isdigit() and b.isdigit()) or (a.isalpha() and b.isalpha()) else ""


def script(mark, text):
    """Raised (^) or lowered (_) text on the line. Signs that are always raised say the same without a mark."""
    text = text.strip()
    if not text or re.fullmatch(r"[*′″'†‡§°®™]+", text):
        return text
    return mark + (text if ONE_THING.fullmatch(text) else f"({text})")


def scripts(text):
    """The line with its raised and lowered text written so that 10⁶ does not read as 106."""
    for kind in (RAISED, LOWERED):
        text = text.replace(BACK + kind, "")
    if BACK not in text:
        return text
    out, at = "", 0
    for m in SCRIPT.finditer(text):
        out += text[at:m.start()]
        inner = m[2]
        plain = inner.strip()
        # "1st" and "Name™" mean the same on the line.
        same = m[1] == RAISED and ((out[-1:].isdigit() and plain.lower() in ("st", "nd", "rd", "th")) or plain in ("TM", "SM"))
        said = plain if same else script("^" if m[1] == RAISED else "_", inner)
        out += inner[:len(inner) - len(inner.lstrip())] + said + inner[len(inner.rstrip()):]
        at = m.end()
        if plain and not same:
            out += touch(out, text[at:])
    return out + text[at:]


def math(node, reader):
    """An equation on one line, such as (a + b)/2 or 10^6."""
    if node.tag == "m:oMathPara":
        return "\n".join(filter(None, (piece(k, reader) for k in node.kids)))
    parts, was = "", ""
    for k in node.kids:
        text = piece(k, reader)
        if not text:
            continue
        built = k.tag not in ("m:r", "m:e")
        apart = touch(parts, text) if built or was == "built" else ""
        if (k.tag == "m:f" and parts[-1:].isalnum()) or (was == "m:f" and text[:1].isalnum()):
            apart = " "
        parts += apart + text
        was = k.tag if k.tag == "m:f" else "built" if built else ""
    return parts


def piece(k, reader):
    tag = k.tag
    if tag == "m:r":
        return "" if reader.hides(k) else readable("".join(t.text for t in k.kids if t.tag in ("m:t", "w:t")), "", reader.unread)
    if tag in ("w:del", "w:moveFrom"):
        reader.unread["changes"] = 1
        return ""
    if tag in ("m:oMath", "m:e", "w:ins", "w:moveTo", "m:box", "w:sdt", "w:sdtContent"):
        return math(k, reader)
    if not tag.startswith("m:"):
        return reader.inline(Node2(Node("", {}), [k]))
    if tag.endswith("Pr") or tag == "m:argPr":
        return ""
    how = k.first(tag + "Pr") or Node("", {})
    if how.first("m:ctrlPr", "w:del") or how.first("m:ctrlPr", "w:moveFrom"):
        # Its frame is deleted. What is in it says for itself whether it is too.
        reader.unread["changes"] = 1
        return "".join(math(part, reader) for part in k.kids if not part.tag.endswith("Pr"))

    def has(name):
        return how.first(name) is not None and how.val(name, name="m:val") not in OFF

    def sign_of(name, otherwise):
        return otherwise if how.first(name) is None else how.val(name, name="m:val")

    def of(name):
        part = k.first(name)
        return "" if part is None else math(part, reader).strip()

    def one(name, words=False):
        """A part of it, in brackets when it is more than one number or letter."""
        text, inside = of(name), [e for e in (k.first(name) or Node("", {})).kids if not e.tag.endswith("Pr")]
        alone = re.fullmatch(r"\d+(?:[.,]\d+)*|[^\W\d_]" + (r"|[\w.,%′°]+" if words else ""), text)
        return text if not text or alone or (len(inside) == 1 and inside[0].tag == "m:d") else f"({text})"

    reader.unread["equations"] = 1
    if tag == "m:f":
        return one("m:num") + ("¦" if sign_of("m:type", "") == "noBar" else "/") + one("m:den")
    if tag in ("m:sSup", "m:sSub", "m:sSubSup"):
        return one("m:e", True) + script("_", of("m:sub")) + script("^", of("m:sup"))
    if tag == "m:sPre":
        return script("_", of("m:sub")) + script("^", of("m:sup")) + one("m:e", True)
    if tag == "m:rad":
        deg = "" if has("m:degHide") else of("m:deg")
        return f"root {deg} of ({of('m:e')})" if deg else f"√({of('m:e')})"
    if tag == "m:nary":
        return f"{sign_of('m:chr', '∫')}{script('_', of('m:sub'))}{script('^', of('m:sup'))} {of('m:e')}"
    if tag == "m:d":
        return sign_of("m:begChr", "(") + sign_of("m:sepChr", "|").join(math(e, reader).strip() for e in k.kids if e.tag == "m:e") + sign_of("m:endChr", ")")
    if tag == "m:func":
        return f"{of('m:fName')} {of('m:e')}"
    if tag in ("m:limLow", "m:limUpp"):
        return of("m:e") + script("_" if tag == "m:limLow" else "^", of("m:lim"))
    if tag == "m:acc":
        return one("m:e") + sign_of("m:chr", "\u0302")
    if tag == "m:bar":
        return f"{'overline' if sign_of('m:pos', 'bot') == 'top' else 'underline'}({of('m:e')})"
    if tag == "m:groupChr":
        return f"{sign_of('m:chr', '⏟')}({of('m:e')})"
    if tag == "m:eqArr":
        # An "&" in it only says where its lines stand below each other.
        return "; ".join(math(e, reader).replace("&", "").strip() for e in k.kids if e.tag == "m:e")
    if tag == "m:m":
        return "[" + "; ".join(", ".join(math(e, reader).strip() for e in r.kids if e.tag == "m:e") for r in k.kids if r.tag == "m:mr") + "]"
    if tag == "m:borderBox" and any(has(n) for n in ("m:strikeH", "m:strikeV", "m:strikeBLTR", "m:strikeTLBR")):
        return f"~~{of('m:e')}~~"
    if tag == "m:phant" and how.val("m:show", name="m:val") in OFF:
        return ""
    return math(k, reader)


DIGITS = ((1000, "m"), (900, "cm"), (500, "d"), (400, "cd"), (100, "c"), (90, "xc"), (50, "l"), (40, "xl"), (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i"))


def counted(n, how):
    """A number of a list as Word writes it."""
    if how == "decimalZero":
        return f"{n:02}"
    if how == "ordinal":
        return f"{n}{'th' if n % 100 in (11, 12, 13) else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"
    out = ""
    if how in ("lowerLetter", "upperLetter") and 0 < n <= 780:
        out = chr(97 + (n - 1) % 26) * ((n - 1) // 26 + 1)
    elif how in ("lowerRoman", "upperRoman") and 0 < n < 4000:
        for value, letters in DIGITS:
            out += letters * (n // value)
            n %= value
    return (out.upper() if how.startswith("upper") else out) if out else str(n)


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
        self.counts, self.started, self.notes, self.boxes = {}, set(), [], []
        self.styles, self.chains, self.said, self.at, self.usual, self.in_cell = {}, {}, {}, None, None, 0
        styles = self.part("styles")
        for s in styles.all("w:style"):
            self.styles[s.at.get("w:styleId")] = s
            if s.at.get("w:type") == "paragraph" and s.at.get("w:default", "0") not in OFF:
                self.usual = s.at.get("w:styleId")
        self.always = styles.first("w:docDefaults", "w:rPrDefault", "w:rPr") or Node("", {})
        lists = self.part("numbering")
        kinds = {k.at.get("w:abstractNumId"): k for k in lists.all("w:abstractNum")}
        which = {n.at.get("w:numId"): n.val("w:abstractNumId") for n in lists.all("w:num")}
        #: {the number of a list: (which count it goes on with, {level: how it is numbered}, {level: where it starts anew})}
        self.lists = {}
        for n in lists.all("w:num"):
            of = which[n.at.get("w:numId")]
            # A list may only name the style that holds it.
            style = self.styles.get(kinds[of].val("w:numStyleLink")) if of in kinds else None
            of = which.get(style.val("w:pPr", "w:numPr", "w:numId"), of) if style else of
            levels = {k.at.get("w:ilvl"): k for k in kinds[of].kids if k.tag == "w:lvl"} if of in kinds else {}
            anew = {}
            for o in n.kids:
                if o.tag == "w:lvlOverride":
                    level = o.at.get("w:ilvl")
                    if o.first("w:lvl"):
                        levels[level] = o.first("w:lvl")
                    if o.first("w:startOverride"):
                        anew[level] = number(o.val("w:startOverride"), 1, 100_000)
            self.lists[n.at.get("w:numId")] = (of, levels, anew)

    def part(self, kind):
        """The part of a kind the document points to, or an empty one."""
        name = next((where for what, where, outside in self.links.values() if what == kind and not outside), None)
        return (self.package.xml(name) if name else None) or Node("", {})

    def chain(self, at):
        """A style and each style that one is based on."""
        if at not in self.chains:
            out, of = [], at
            while of in self.styles and of not in out:
                out.append(of)
                of = self.styles[of].val("w:basedOn")
            self.chains[at] = [self.styles[of] for of in out]
        return self.chains[at]

    def style(self, paragraph):
        """The paragraph's own settings, then those of its style and of each style that one is based on."""
        own = paragraph.first("w:pPr") or Node("", {})
        yield "", own, None
        at = own.val("w:pStyle") or self.usual
        if at and at not in self.styles:
            # Small programs write no list of styles. Word's own ids are the names without the space, such as "Heading1".
            yield re.sub(r"(\d)$", r" \1", at.lower()), Node("", {}), at
        for style in self.chain(at):
            yield (style.val("w:name") or "").lower(), style.first("w:pPr") or Node("", {}), style.at.get("w:styleId")

    def looks(self, run, tag):
        """A run's setting: its own, else the one of its style, and the one of the paragraph's style."""
        own = run.first("w:rPr", tag)
        if own is not None:
            return own, None, None
        return None, self.by_style(run.val("w:rPr", "w:rStyle"), tag), self.by_style(self.at, tag)

    def by_style(self, at, tag):
        if (at, tag) not in self.said:
            self.said[at, tag] = next((n for n in (s.first("w:rPr", tag) for s in self.chain(at)) if n is not None), None)
        return self.said[at, tag]

    def on(self, run, tag):
        own, *styles = self.looks(run, tag)
        said = [n is not None and n.at.get("w:val", "1") not in OFF for n in (own, self.always.first(tag), *styles)]
        # Word turns such a setting off again when both styles have it.
        return said[0] if own is not None else said[1] or said[2] != said[3]

    def setting(self, run, tag, name="w:val"):
        return next((n.at[name] for n in (*self.looks(run, tag), self.always.first(tag)) if n is not None and name in n.at), "")

    def hides(self, run):
        if not self.on(run, "w:vanish"):
            return False
        if any(k.tag in ("w:t", "w:sym", "m:t") for k in run.kids):
            self.unread["hidden"] = 1
        return True

    def unfilled(self, field):
        """A field of a template nobody filled in: what it shows is Word's own "Click or tap here to enter text."."""
        if field.first("w:sdtPr", "w:showingPlcHdr") is None or field.val("w:sdtPr", "w:showingPlcHdr") in OFF:
            return False
        self.unread["unfilled"] += 1
        return True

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
                self.table(node, out)
            elif node.tag == "w:sdt":
                # The table of contents says every heading once more.
                if (node.val("w:sdtPr", "w:docPartObj", "w:docPartGallery") or "") == "Table of Contents":
                    self.unread["contents"] = 1
                elif not self.unfilled(node):
                    self.blocks(node.first("w:sdtContent") or Node("", {}), out)
            elif node.tag in ("w:ins", "w:moveTo", "w:customXml"):
                self.blocks(node, out)
            elif node.tag in ("m:oMath", "m:oMathPara"):
                out.add(math(node, self))
            elif node.tag == "mc:AlternateContent":
                self.blocks(node.first("mc:Choice") or node.first("mc:Fallback") or Node("", {}), out)
            elif node.tag in ("w:altChunk", "w:subDoc"):
                self.unread["embedded"] += 1
            elif node.tag in ("w:del", "w:moveFrom"):
                self.unread["changes"] = 1

    def table(self, node, out):
        """A table, read row by row. What holds another table only to place it on the page is read as if it were not there."""
        rows, ready = self.rows(node), []
        if self.in_cell:
            # In a cell of a table with more cells there is room for lines only: one for each row, its cells side by side.
            for row in rows:
                cells = [re.sub(r"\s*\n\s*", "; ", c.strip()) for c in self.cells(row)]
                while cells and not cells[-1]:
                    cells.pop()
                ready.append(", ".join(c or "(empty)" for c in cells))
            return out.add("\n".join(filter(None, ready)))
        for row in rows:
            alone = self.alone(row)
            if alone is not None and (len(rows) == 1 or next(alone.all("w:tbl"), None) is not None):
                out.add(table(ready))
                ready = []
                self.blocks(alone, out)
            else:
                ready.append(self.cells(row))
        out.add(table(ready))

    def alone(self, row):
        """The only cell of a row, when it has one."""
        cells, stack = [], row.kids[::-1]
        while stack:
            k = stack.pop()
            if k.tag == "w:tc":
                cells.append(k)
            elif k.tag in ("w:customXml", "w:sdtContent") or (k.tag == "w:sdt" and not k.first("w:sdtPr", "w:showingPlcHdr")):
                stack.extend(reversed(k.kids))
            elif k.tag == "w:sdt":
                return None
        return cells[0] if len(cells) == 1 and not cells[0].first("w:tcPr", "w:cellDel") and not cells[0].first("w:tcPr", "w:vMerge") else None

    def rows(self, node):
        out = []
        for row in node.kids:
            if row.tag in ("w:ins", "w:customXml", "w:sdtContent") or (row.tag == "w:sdt" and not self.unfilled(row)):
                out += self.rows(row)
            if row.tag != "w:tr":
                continue
            if row.first("w:trPr", "w:del"):
                self.unread["changes"] = 1
                continue
            out.append(row)
        return out

    def cells(self, row):
        # A row may begin some columns further in.
        out = [""] * number(row.val("w:trPr", "w:gridBefore"), 0, 100) if row.tag == "w:tr" else []
        for c in row.kids:
            if c.tag in ("w:customXml", "w:sdt", "w:sdtContent"):
                empty = c.tag == "w:sdt" and self.unfilled(c)
                out += [""] * sum(number(k.val("w:tcPr", "w:gridSpan"), 1, 100) for k in c.all("w:tc")) if empty else self.cells(c)
            if c.tag != "w:tc":
                continue
            if c.first("w:tcPr", "w:cellDel"):
                self.unread["changes"] = 1
                continue
            inner = Writer(self.most)
            self.in_cell += 1
            self.blocks(c, inner)
            self.in_cell -= 1
            out.append("" if c.first("w:tcPr", "w:vMerge") and c.val("w:tcPr", "w:vMerge") != "restart" else inner.text())
            out += [""] * (number(c.val("w:tcPr", "w:gridSpan"), 1, 100) - 1)
        return out

    @staticmethod
    def contents(node, text):
        """Is a line in the style of a table of contents one of it: does it lead to a heading, or end with a page?"""
        return ("\t" in text and re.fullmatch(r"\s*[\divxlc]+", text.rpartition("\t")[2])) or any(
            k.at.get("w:anchor", "").lower().startswith("_toc") if k.tag == "w:hyperlink" else re.search(r"\b(?:TOC|PAGEREF)\b", k.text) for k in node.all("w:hyperlink", "w:instrText"))

    def paragraph(self, node, out):
        self.at = node.val("w:pPr", "w:pStyle") or self.usual
        before = self.unread["hidden"]
        self.unread["hidden"] = 0
        text = scripts(self.inline(node)).strip()
        unseen, self.unread["hidden"] = self.unread["hidden"], self.unread["hidden"] or before
        boxes, self.boxes = self.boxes, []
        heading = level = numbered = deep = None
        names = []
        for name, settings, at in self.style(node):
            names.append(at)
            if re.match(r"toc \d", name) and self.contents(node, text):
                self.unread["contents"] = 1
                return
            if heading is None:
                found = HEADING.match(name)
                outline = settings.val("w:outlineLvl")
                heading = int(found[1]) if found else 1 if name == "title" else number(outline, 9, 9) + 1 if outline else None
            if numbered is None:
                numbered = settings.val("w:numPr", "w:numId")
            if level is None:
                level = settings.val("w:numPr", "w:ilvl")
            if deep is None:
                # Word's own styles for a list in a list, such as "List Bullet 2", say it only in their name.
                deep = re.match(r"list (?:bullet|number) ([2-5])$", name)
        mark = None
        # A line that is not there, because it is deleted or hidden, has no number. One that is only empty has.
        if numbered in self.lists and (text or not (unseen or node.first("w:pPr", "w:rPr", "w:del"))):
            if level is None:
                level = next((n for at in names if at for n, k in self.lists[numbered][1].items() if k.val("w:pStyle") == at), None)
            level = number(level, 0, 8)
            mark = self.mark(numbered, level)
        if text and heading is not None and heading < 10:
            out.add("#" * min(heading, 6) + " " + (mark + " " if mark else "") + re.sub(r"\s*\n\s*", " ", text))
        elif text and mark is not None:
            out.add(item(text, int(deep[1]) - 1 if deep else level, mark or "-"), True)
        else:
            out.add(text)
        for box in boxes:
            self.blocks(box, out)

    def mark(self, of, level):
        """The number in front of a line as the document shows it, such as "2.1" or "(a)", or "" for a line with a point."""
        count, levels, anew = self.lists[of]
        how = levels.get(str(level))

        def kind(n):
            return levels[str(n)].val("w:numFmt") or "decimal" if str(n) in levels else "bullet"

        def first(n):
            return anew.get(str(n), number(levels[str(n)].val("w:start"), 1, 100_000) if str(n) in levels else 1)

        def again(n):
            """Does a deeper level begin again after this line?"""
            after = levels[str(n)].val("w:lvlRestart") if str(n) in levels else None
            return after is None or level < number(after, 9, 9)

        # Lists that share their levels share their count too, until one of them says where it starts.
        counts = self.counts.setdefault(count, {})
        if str(level) in anew and (of, level) not in self.started:
            counts.pop(level, None)
        self.started.add((of, level))
        counts[level] = counts[level] + 1 if level in counts else first(level)
        for deeper in [n for n in counts if n > level and again(n)]:
            del counts[deeper]
        if how is None or kind(level) in ("bullet", "none"):
            return ""
        said = how.val("w:lvlText")
        legal = how.first("w:isLgl") and how.val("w:isLgl") not in OFF

        def part(found):
            n = int(found[1]) - 1
            return "" if kind(n) in ("bullet", "none") else counted(counts.get(n, first(n)), "decimal" if legal else kind(n))

        return re.sub(r"%([1-9])", part, f"%{level + 1}." if said is None else said).strip()

    def inline(self, node):
        out, equation = "", False
        for k in node.kids:
            text, was = "", equation
            if k.tag == "w:r":
                text = self.run(k)
            elif k.tag == "w:hyperlink":
                _, where, outside = self.links.get(k.at.get("r:id"), ("", "", False))
                text = self.inline(k)
                text = link(text, where) if outside else text
            elif k.tag in ("w:del", "w:moveFrom"):
                self.unread["changes"] = 1
            elif k.tag in ("m:oMath", "m:oMathPara"):
                text, was = math(k, self), True
                equation = bool(text) or equation
            elif k.tag == "mc:AlternateContent":
                text = self.inline(k.first("mc:Choice") or k.first("mc:Fallback") or Node("", {}))
            elif k.tag in ("w:ins", "w:moveTo", "w:smartTag", "w:sdtContent", "w:fldSimple", "w:customXml", "w:dir", "w:bdo") or (k.tag == "w:sdt" and not self.unfilled(k)):
                text = self.inline(k)
            out += (touch(out, text) if was and text[:1].isdigit() else "") + text
            if text and not k.tag.startswith("m:"):
                equation = False
        return out

    def run(self, run):
        if self.hides(run):
            return ""
        out, font, refers = [], None, False
        for k in run.kids:
            if k.tag == "w:t":
                if font is None and not k.text.isascii():
                    font = self.setting(run, "w:rFonts", "w:ascii") or self.setting(run, "w:rFonts", "w:hAnsi")
                out.append(readable(k.text, font, self.unread))
            elif k.tag == "w:sym":
                code = k.at.get("w:char", "")
                out.append(sign(int(code, 16) if re.fullmatch(r"[0-9A-Fa-f]{1,6}", code) else 0, k.at.get("w:font"), self.unread))
            elif k.tag in ("w:br", "w:cr"):
                out.append("\n")
            elif k.tag in ("w:tab", "w:ptab"):
                out.append("\t")
            elif k.tag == "w:noBreakHyphen":
                out.append("-")
            elif k.tag == "w:ruby":
                # How a word is said stands small above it.
                said = self.inline(k.first("w:rt") or Node("", {})).strip()
                out.append(self.inline(k.first("w:rubyBase") or Node("", {})) + (f" ({said})" if said else ""))
            elif k.tag in ("w:footnoteReference", "w:endnoteReference"):
                n, kind = k.at.get("w:id", ""), k.tag[2:-9]
                mark = f"[^{'e' if kind == 'endnote' else ''}{n}]"
                self.notes.append((mark, kind, n))
                out.append(mark)
                refers = True
            elif k.tag == "mc:AlternateContent" and next(k.all(":symEx"), None):
                # A sign such as a smiley, which an older Word gets as text.
                symbol = next(k.all(":symEx")).at
                code = symbol.get(":char", "")
                out.append(sign(int(code, 16) if re.fullmatch(r"[0-9A-Fa-f]{1,6}", code) else 0, symbol.get(":font"), self.unread))
            elif k.tag in ("w:drawing", "w:pict", "w:object", "mc:AlternateContent"):
                self.boxes += seen(Node2(k, [k]), self.unread)
        text = "".join(out)
        if text.strip() and (self.on(run, "w:strike") or self.on(run, "w:dstrike")):
            text = f"~~{text}~~"
        where = {"superscript": RAISED, "subscript": LOWERED}.get(self.setting(run, "w:vertAlign"))
        # The mark of a footnote is raised too, and says already what it is.
        return f"{where}{text}{BACK}" if where and text.strip() and not refers and BACK not in text else text


def Node2(like, kids):
    """The same element with other children."""
    node = Node(like.tag, like.at)
    node.kids = kids
    return node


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
                        if not self.footer(s):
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

    def footer(self, shape):
        """Is it a line at the edge of every slide? The number of the slide is said already."""
        if self.holds(shape) not in ("dt", "ftr", "sldNum", "hdr"):
            return False
        if self.holds(shape) != "sldNum" and self.plain(shape):
            self.unread["footers"] = 1
        return True

    @staticmethod
    def hides(_):
        return False

    def inline(self, node):
        return self.line(node)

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
                if not self.footer(s):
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
        return scripts(self.pieces(p))

    def pieces(self, p):
        out, equation = "", False
        for k in p.kids:
            if k.tag == "a:br":
                out += "\n"
            elif k.tag in ("a:r", "a:fld"):
                how = k.first("a:rPr") or Node("", {})
                text = self.letters("".join(t.text for t in k.kids if t.tag == "a:t"), how)
                to = how.first("a:hlinkClick")
                _, where, outside = self.links.get(to.at.get("r:id"), ("", "", False)) if to else ("", "", False)
                text = link(text, where) if outside else text
                text = f"~~{text}~~" if text.strip() and how.at.get("strike", "noStrike") != "noStrike" else text
                raised = re.fullmatch(r"(-?)0*[1-9][\d.]*%?", how.at.get("baseline", ""))
                out += touch(out, text) if equation and text[:1].isdigit() else ""
                out += f"{LOWERED if raised[1] else RAISED}{text}{BACK}" if raised and text.strip() else text
                equation = False
            elif k.tag in ("m:oMath", "m:oMathPara"):
                text = math(k, self)
                out += (touch(out, text) if text[:1].isdigit() else "") + text
                equation = bool(text)
            elif k.tag == "mc:AlternateContent":
                out += self.pieces(k.first("mc:Choice") or k.first("mc:Fallback") or Node("", {}))
            elif k.tag == ":m":
                out += self.pieces(k)
        return out

    def letters(self, text, how):
        """The text of a run. The font for signs is often still named for the ordinary words after one."""
        signs, latin = (how.first(tag).at.get("typeface", "") if how.first(tag) else "" for tag in ("a:sym", "a:latin"))
        if latin.lower() in SIGN_FONTS:
            return readable(text, latin, self.unread, True)
        return readable(text, signs, self.unread, text.strip() in ("J", "L"))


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

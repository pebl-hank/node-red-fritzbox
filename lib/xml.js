'use strict';
// Small XML reader for the documents of the FRITZ!Box (TR-064 descriptions, SOAP answers, call list,
// phonebooks). Covers what these documents use; it is not a complete XML parser.

// One piece of XML: comment, CDATA, instruction/doctype, end tag, start tag or text.
const TOKEN = new RegExp([
    '<!--[\\s\\S]*?-->',
    '<!\\[CDATA\\[(?<cdata>[\\s\\S]*?)\\]\\]>',
    '<\\?[\\s\\S]*?\\?>',
    '<!DOCTYPE[^>]*>',
    '</(?<endTag>[^\\s>]+)\\s*>',
    '<(?<startTag>[^\\s/>!?]+)(?<attributes>(?:\\s+[^\\s=>/]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\'))*)\\s*(?<selfClosing>/?)>',
    '(?<text>[^<]+)',
].join('|'), 'y');
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Replace the predefined XML entities and numeric ones (&#228; or &#xE4;). */
function decodeXmlEntities(text) {
    const named = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
    return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(lt|gt|quot|apos|amp));/gi, (entity, hex, decimal, name) => {
        if (name) {
            return named[name.toLowerCase()];
        }
        const codePoint = hex ? parseInt(hex, 16) : parseInt(decimal, 10);
        return codePoint <= 0x10FFFF ? String.fromCodePoint(codePoint) : entity;
    });
}

/** Make a text safe for use inside an XML element. */
function escapeXml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** Name without namespace prefix: "s:Body" -> "Body". */
function localName(name) {
    return name.substring(name.indexOf(':') + 1);
}

/** Attributes of a start tag as object. */
function parseAttributes(text) {
    const attributes = {};
    for (const match of text.matchAll(ATTRIBUTE)) {
        attributes[localName(match[1])] = decodeXmlEntities(match[2] !== undefined ? match[2] : match[3]);
    }
    return attributes;
}

/**
 * Parse a document. Returns the root element; every element is
 * { name (without prefix), attributes, children: [elements], text }.
 * Throws an error if the text is not well-formed.
 */
function parseXml(xml) {
    const documentNode = { name: '', attributes: {}, children: [], text: '' };
    const openElements = [documentNode];
    const text = String(xml).replace(/^\uFEFF/, '');
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < text.length) {
        const match = TOKEN.exec(text);
        if (!match) {
            throw new Error('Invalid XML');
        }
        const token = match.groups;
        const current = openElements[openElements.length - 1];
        if (token.text !== undefined) {
            current.text += decodeXmlEntities(token.text);
        } else if (token.cdata !== undefined) {
            current.text += token.cdata;
        } else if (token.startTag !== undefined) {
            const element = {
                name: localName(token.startTag),
                attributes: parseAttributes(token.attributes),
                children: [],
                text: '',
            };
            current.children.push(element);
            if (!token.selfClosing) {
                openElements.push(element);
            }
        } else if (token.endTag !== undefined) {
            if (openElements.length === 1 || current.name !== localName(token.endTag)) {
                throw new Error('Invalid XML');
            }
            openElements.pop();
        }
    }
    if (openElements.length !== 1 || documentNode.children.length !== 1) {
        throw new Error('Invalid XML');
    }
    return documentNode.children[0];
}

/** First direct child with this name, or undefined. */
function childOf(element, name) {
    return element ? element.children.find((child) => child.name === name) : undefined;
}

/** All direct children with this name (empty list if the element is missing). */
function childrenOf(element, name) {
    return element ? element.children.filter((child) => child.name === name) : [];
}

/** Trimmed text of a direct child, '' if missing. */
function childText(element, name) {
    const child = childOf(element, name);
    return child ? child.text.trim() : '';
}

/** All elements with this name at any depth. */
function findAll(element, name) {
    const found = [];
    for (const child of element.children) {
        if (child.name === name) {
            found.push(child);
        }
        found.push(...findAll(child, name));
    }
    return found;
}

module.exports = { parseXml, childOf, childrenOf, childText, findAll, escapeXml, decodeXmlEntities };

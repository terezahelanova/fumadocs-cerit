import { remark } from "remark";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";

interface ContentBlock {
    heading?: string;
    content: string;
    searchableContent: string;
}

interface HeadingEntry {
    id: string;
    content: string;
}

interface AstNode {
    type: string;
    name?: string | null;
    value?: string;
    meta?: string | null;
    identifier?: string;
    url?: string;
    title?: string | null;
    attributes?: {
        type: string;
        name?: string;
        value?: unknown;
    }[];
    children?: AstNode[];
    data?: object;
    position?: { start?: { offset?: number }; end?: { offset?: number } };
}

const MDX_TEXT_ATTRIBUTES = ["title", "description", "label"];
const htmlParser = remark();
const mdxStringifier = remark().use(remarkGfm).use(remarkMdx);
type MarkdownRoot = ReturnType<typeof mdxStringifier.parse>;

function isMdxElement(node: AstNode): boolean {
    return node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";
}

function isCustomComponent(node: AstNode): boolean {
    return isMdxElement(node) && !/^[a-z]/.test(node.name ?? "");
}

function isHiddenElement(node: AstNode): boolean {
    return isMdxElement(node) && /^(script|style)$/i.test(node.name ?? "");
}

function isImage(node: AstNode): boolean {
    return (
        node.type === "image" ||
        node.type === "imageReference" ||
        (isMdxElement(node) && node.name === "img")
    );
}

function stringAttribute(node: AstNode, name: string): string {
    const attr = node.attributes?.find(
        (attr) => attr.type === "mdxJsxAttribute" && attr.name === name,
    );
    return typeof attr?.value === "string" ? attr.value : "";
}

function createTextExtractor() {
    const htmlBlocks = new Map<string, boolean>();
    function isBlockHtml(node: AstNode): boolean {
        if (!isMdxElement(node)) return false;
        if (node.type === "mdxJsxFlowElement") return true;
        const name = node.name ?? "";
        if (name === "br") return false;
        if (!/^[a-z][a-z0-9-]*$/.test(name)) return false;
        if (!htmlBlocks.has(name)) {
            htmlBlocks.set(
                name,
                htmlParser.parse(`<${name}>text</${name}>`).children[0]?.type === "html",
            );
        }
        return htmlBlocks.get(name) === true;
    }

    function isBlock(node: AstNode): boolean {
        switch (node.type) {
            case "paragraph":
            case "heading":
            case "list":
            case "listItem":
            case "blockquote":
            case "table":
            case "tableRow":
            case "tableCell":
            case "code":
            case "footnoteDefinition":
                return true;
            default:
                return isBlockHtml(node);
        }
    }

    function childrenText(children: AstNode[]): string {
        let text = "";
        for (const [index, child] of children.entries()) {
            if (index > 0 && (isBlock(child) || isBlock(children[index - 1]))) {
                text += " ";
            }
            text += extractSearchableText(child);
        }
        return text;
    }

    function extractSearchableText(node: AstNode): string {
        if (isImage(node) || isHiddenElement(node)) return "";

        switch (node.type) {
            case "text":
            case "inlineCode":
            case "code":
                return node.value ?? "";
            case "definition":
            case "footnoteReference":
            case "mdxjsEsm":
            case "mdxFlowExpression":
            case "mdxTextExpression":
            case "html":
                return "";
        }

        if (node.type === "break" || (isMdxElement(node) && node.name === "br")) return "\n";

        const text = childrenText(node.children ?? []);
        if (!isCustomComponent(node)) return text;

        const attributes = MDX_TEXT_ATTRIBUTES.filter(
            (name) => node.name !== "CodeBlock" || name !== "title",
        )
            .map((name) => stringAttribute(node, name))
            .filter(Boolean);
        return attributes.length ? ` ${[...attributes, text].filter(Boolean).join(" ")} ` : text;
    }

    return { isBlockHtml, isBlock, extractSearchableText };
}

function headingText(node: AstNode): string {
    return stringify(node)
        .replace(/^#{1,6}\s+/, "")
        .trim();
}

function headingId(node: AstNode): string | undefined {
    const data = node.data as { hProperties?: { id?: unknown } } | undefined;
    const id = data?.hProperties?.id;
    return typeof id === "string" ? id : undefined;
}

function sourceOf(source: string, node: AstNode): string {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    return start != null && end != null ? source.slice(start, end).trim() : "";
}

function collectDefinitions(node: AstNode, definitions = new Map<string, AstNode>()) {
    if (node.type === "definition" && node.identifier && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node);
    }
    for (const child of node.children ?? []) collectDefinitions(child, definitions);
    return definitions;
}

function normalizeSnippet(node: AstNode, definitions: Map<string, AstNode>): AstNode {
    if (
        isImage(node) ||
        isHiddenElement(node) ||
        node.type === "footnoteReference" ||
        node.type === "definition"
    ) {
        return { type: "text", value: "" };
    }

    if (node.type === "code" && node.meta != null) {
        return { ...node, meta: null };
    }
    if (isMdxElement(node) && node.name === "CodeBlock") {
        node = {
            ...node,
            attributes: node.attributes?.filter((attr) => attr.name !== "title"),
        };
    }
    if (node.type === "linkReference") {
        const definition = definitions.get(node.identifier ?? "");
        if (definition?.url !== undefined) {
            return {
                ...node,
                type: "link",
                url: definition.url,
                title: definition.title,
                children: node.children?.map((child) => normalizeSnippet(child, definitions)),
            };
        }
    }
    if (!node.children) return node;

    const children = node.children
        .filter((child) => child.type !== "definition")
        .map((child) => normalizeSnippet(child, definitions));

    const changed =
        children.length !== node.children.length ||
        children.some((child, index) => child !== node.children?.[index]);
    return changed ? { ...node, children } : node;
}

function stringify(node: AstNode): string {
    return mdxStringifier
        .stringify({ type: "root", children: [node as MarkdownRoot["children"][number]] })
        .trim();
}

function htmlElement(name: string, children: AstNode[]): AstNode {
    return { type: "mdxJsxTextElement", name, attributes: [], children };
}

export function extractContentBlocks(source: string, tree: MarkdownRoot) {
    const contents: ContentBlock[] = [];
    const headings: HeadingEntry[] = [];
    const definitions = collectDefinitions(tree);
    const { isBlockHtml, isBlock, extractSearchableText } = createTextExtractor();
    let lastHeading: string | undefined;

    function emit(node: AstNode, ancestors: AstNode[], forceStringify = false) {
        const normalized = normalizeSnippet(node, definitions);
        const wrapped = ancestors.reduceRight<AstNode>(
            (child, ancestor) => ({ ...ancestor, children: [child] }),
            normalized,
        );
        const content =
            forceStringify || wrapped !== node ? stringify(wrapped) : sourceOf(source, node);
        const searchableContent = extractSearchableText(wrapped).trim();
        if (!content || !searchableContent) return;

        contents.push({
            ...(lastHeading === undefined ? {} : { heading: lastHeading }),
            content,
            searchableContent,
        });
    }

    function walkMixed(nodes: AstNode[], ancestors: AstNode[]) {
        let inline: AstNode[] = [];
        function flush() {
            if (inline.length) emit({ type: "paragraph", children: inline }, ancestors, true);
            inline = [];
        }
        for (const node of nodes) {
            if (isHiddenElement(node)) continue;
            if (isBlock(node) || hasBlockChildren(node)) {
                flush();
                walkNode(node, ancestors, true);
            } else {
                inline.push(node);
            }
        }
        flush();
    }

    function hasBlockChildren(node: AstNode): boolean {
        return (
            isMdxElement(node) &&
            (node.children ?? []).some((child) => isBlock(child) || hasBlockChildren(child))
        );
    }

    function emitTableRows(rows: AstNode[], ancestors: AstNode[]) {
        for (const [index, row] of rows.entries()) {
            const header = index === 0;
            const cells = (row.children ?? []).map((cell) =>
                htmlElement(header ? "th" : "td", cell.children ?? []),
            );
            const table = htmlElement("table", [
                htmlElement(header ? "thead" : "tbody", [htmlElement("tr", cells)]),
            ]);
            emit({ type: "paragraph", children: [table] }, ancestors, true);
        }
    }

    function visitHeading(node: AstNode) {
        lastHeading = headingId(node);
        if (lastHeading) {
            headings.push({
                id: lastHeading,
                content: headingText(normalizeSnippet(node, definitions)),
            });
        }
    }

    function walkMdx(node: AstNode, ancestors: AstNode[], forceStringify: boolean) {
        if (isHiddenElement(node)) return;

        if (node.name === "tr") return emit(node, ancestors, true);

        const children = node.children ?? [];
        if (!children.length) return emit(node, ancestors, forceStringify);

        if (isCustomComponent(node)) {
            const attributeBlock = { ...node, children: [] };
            if (extractSearchableText(attributeBlock).trim()) {
                emit(attributeBlock, ancestors, true);
            }
            return walkMixed(children, ancestors);
        }

        if (node.type === "mdxJsxFlowElement" || hasBlockChildren(node)) {
            return walkMixed(children, [...ancestors, node]);
        }

        emit(node, ancestors, forceStringify);
    }

    function walkNode(node: AstNode, ancestors: AstNode[], forceStringify: boolean) {
        const children = node.children ?? [];
        switch (node.type) {
            case "heading":
                return visitHeading(node);
            case "definition":
                return;
            case "list":
            case "listItem":
            case "footnoteDefinition":
                return walk(children, ancestors, true);
            case "blockquote":
                return walk(children, [...ancestors, node], true);
            case "table":
                return emitTableRows(children, ancestors);
            case "code":
                return emit(node, [], true);
            case "paragraph":
                if (children.some((child) => isBlockHtml(child) || hasBlockChildren(child))) {
                    return walkMixed(children, ancestors);
                }
                return emit(node, ancestors, forceStringify);
            case "mdxJsxFlowElement":
            case "mdxJsxTextElement":
                return walkMdx(node, ancestors, forceStringify);
            default:
                return emit(node, ancestors, forceStringify);
        }
    }

    function walk(nodes: AstNode[], ancestors: AstNode[] = [], forceStringify = false) {
        for (const node of nodes) walkNode(node, ancestors, forceStringify);
    }

    walk(tree.children ?? []);
    return { headings, contents };
}

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { frontmatter as parseFrontmatter } from 'fumadocs-core/content/md/frontmatter';
import { remarkHeading } from 'fumadocs-core/mdx-plugins/remark-heading';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import { z } from 'zod';
import { extractContentBlocks } from '@/lib/meilisearch/search-toc';

const tocRequestSchema = z.object({
  payload: z.string(),
});


const frontmatterSchema = z.object({
  title: z.string().default('').catch(''),
  key: z.string().default('').catch(''),
}).catch({ title: '', key: '' });

const processor = remark().use(remarkGfm).use(remarkMdx).use(remarkHeading);

function buildToc(content: string) {
  const tree = processor.runSync(processor.parse(content), content);
  return extractContentBlocks(content, tree);
}

export async function POST(request: NextRequest) {
  let payload: string;
  try {
    payload = tocRequestSchema.parse(await request.json()).payload;
  } catch (error) {
    console.error('Invalid TOC request body:', error);
    return NextResponse.json({ error: 'Bad Request' }, { status: 400 });
  }

  try {
    const { content, data } = parseFrontmatter(payload);
    const { title, key } = frontmatterSchema.parse(data);
    return NextResponse.json({ structure: buildToc(content), title, key });
  } catch (error) {
    console.error('Error processing TOC request:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

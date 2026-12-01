import { NextResponse } from 'next/server';

import { getPublicHobby } from '@/lib/mcp-public';

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const item = getPublicHobby(id);

  return item
    ? NextResponse.json(
        { item },
        { headers: { 'Cache-Control': 'public, max-age=3600, s-maxage=86400' } }
      )
    : NextResponse.json(
        { code: 'NOT_FOUND', message: 'Hobby not found.' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
}

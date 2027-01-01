import { dispatch } from "@/server/api/dispatch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function handle(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  return dispatch(req, (await params).path);
}

export { handle as DELETE, handle as GET, handle as PATCH, handle as POST, handle as PUT };

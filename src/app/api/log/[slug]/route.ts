import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { attendanceLog } from "@/lib/server/services/attendance-log";

export const GET = handle(async (_req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  return json(attendanceLog(getContext(), slug));
});

import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { engineState } from "@/db/schema";
import { withEngine } from "./store";

const g = globalThis as typeof globalThis & { __homeCareTicker?: NodeJS.Timeout };

export function startTicker() {
  if (g.__homeCareTicker) return;
  let busy = false;
  let warned = false;
  g.__homeCareTicker = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const rows = await db.select({ mode: sql<string>`${engineState.state}->'clock'->>'mode'` }).from(engineState).where(eq(engineState.id, 1));
      if (rows[0]?.mode !== "manual") await withEngine(() => null);
      warned = false;
    } catch (err) {
      if (!warned) console.warn("[home-care ticker]", (err as Error).message);
      warned = true;
    } finally {
      busy = false;
    }
  }, 500);
}

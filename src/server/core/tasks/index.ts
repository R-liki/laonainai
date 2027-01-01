import type { TaskKind } from "../types";
import { returnHome, type TaskHandler } from "./common";
import { emergency } from "./emergency";
import { fetch } from "./fetch";
import { medication } from "./medication";
import { patrol } from "./patrol";

export const handlers: Record<TaskKind, TaskHandler> = {
  emergency,
  med_remind: medication,
  fetch,
  return_home: returnHome,
  patrol,
};

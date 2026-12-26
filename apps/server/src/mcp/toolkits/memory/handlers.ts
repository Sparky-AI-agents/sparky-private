import { OrchestratorMcpFailure, type ProjectId } from "@sparky/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SparkyMemory from "../../../memory/SparkyMemory.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { MemoryToolkit } from "./tools.ts";

const memoryFailure = (error: SparkyMemory.SparkyMemoryError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const workspaceRootOf = Effect.fnUntraced(function* (projectId: ProjectId | undefined) {
  if (projectId === undefined) return undefined;
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  return Option.getOrUndefined(Option.map(project, (found) => found.workspaceRoot));
});

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  sparky_memory_save: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const memory = yield* SparkyMemory.SparkyMemory;
      const { caller } = yield* loadCaller();
      const scope = input.scope ?? "global";
      const projectRoot = yield* workspaceRootOf(caller?.projectId);
      if (scope === "project" && projectRoot === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Project memory needs a project thread; save with scope global instead.",
        });
      }
      return yield* memory
        .save({ ...input, scope, projectRoot })
        .pipe(Effect.mapError(memoryFailure));
    }),
  ),
  sparky_memory_forget: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const memory = yield* SparkyMemory.SparkyMemory;
      const { caller } = yield* loadCaller();
      const projectRoot = yield* workspaceRootOf(caller?.projectId);
      const forgotten = yield* memory
        .forget({ id: input.id, projectRoot })
        .pipe(Effect.mapError(memoryFailure));
      return { forgotten };
    }),
  ),
});
